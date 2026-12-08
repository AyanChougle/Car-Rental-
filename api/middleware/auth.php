<?php
/**
 * api/middleware/auth.php
 * 
 * Server-Side Authentication & Authorization Middleware using Firebase ID Token.
 */

declare(strict_types=1);

require_once __DIR__ . '/../config/config.php';
require_once __DIR__ . '/../config/database.php';
require_once __DIR__ . '/../services/FirebaseJwtService.php';
require_once __DIR__ . '/cors.php';

class Auth {
    public const VALID_ROLES = ['customer', 'admin', 'super_admin', 'manager', 'executive', 'accountant', 'host'];
    public const STAFF_ROLES = ['super_admin', 'admin', 'manager', 'executive', 'accountant'];
    public const BOOTSTRAP_SUPER_ADMIN_EMAILS = [
        'ayan@kruzly.com',
        'ayan@kruizly.com',
        'admin@kruzly.com',
        'admin@kruizly.com',
        'ayanchougle@gmail.com',
        'carrentpedatabase@gmail.com',
        'currentpedatabase@gmail.com',
    ];

    private static ?array $currentUser = null;
    private static bool $roleEnumEnsured = false;

    /**
     * Ensures `users.role` ENUM supports 'super_admin' so synced elevated roles
     * are never truncated to '' or rejected by MySQL. Safe to call outside transactions.
     */
    public static function ensureUsersRoleEnum(): void {
        if (self::$roleEnumEnsured) {
            return;
        }
        self::$roleEnumEnsured = true;
        try {
            $col = Database::fetchOne("SHOW COLUMNS FROM `users` LIKE 'role'");
            $type = strtolower((string)($col['Type'] ?? ''));
            if ($type !== '' && strpos($type, "'super_admin'") === false) {
                Database::getConnection()->exec(
                    "ALTER TABLE `users` MODIFY COLUMN `role` ENUM('customer', 'admin', 'super_admin', 'manager', 'executive', 'accountant', 'host') NOT NULL DEFAULT 'customer'"
                );
            }
        } catch (Throwable $_) {}
    }

    /**
     * Looks up a staff record in `admin_users` by Firebase UID or normalized email.
     */
    public static function fetchStaffRecord(?string $firebaseUid, ?string $email): ?array {
        $uid = trim((string)$firebaseUid);
        $normEmail = strtolower(trim((string)$email));
        if ($uid === '' && $normEmail === '') {
            return null;
        }
        try {
            return Database::fetchOne(
                "SELECT id, firebase_uid, email, name, role, hub_id FROM `admin_users`
                 WHERE (? <> '' AND firebase_uid = ?)
                    OR (? <> '' AND email IS NOT NULL AND email <> '' AND LOWER(TRIM(email)) = ?)
                 ORDER BY (? <> '' AND firebase_uid = ?) DESC, id ASC
                 LIMIT 1",
                [$uid, $uid, $normEmail, $normEmail, $uid, $uid]
            );
        } catch (Throwable $_) {
            return null;
        }
    }

    public static function isBootstrapSuperAdmin(?string $email): bool {
        $norm = strtolower(trim((string)$email));
        return $norm !== '' && in_array($norm, self::BOOTSTRAP_SUPER_ADMIN_EMAILS, true);
    }

    /**
     * Synchronizes `admin_users` inside an active transaction whenever a user's role changes.
     */
    public static function syncStaffRecordForRole(PDO $pdo, array $targetUser, string $newRole, ?int $hubId = null): void {
        $normRole = strtolower(trim($newRole));
        $uid = trim((string)($targetUser['firebase_uid'] ?? ''));
        $email = strtolower(trim((string)($targetUser['email'] ?? '')));
        $name = trim((string)($targetUser['name'] ?? ''));

        $existing = null;
        if ($uid !== '' || $email !== '') {
            $stmt = $pdo->prepare(
                "SELECT id, hub_id FROM `admin_users`
                 WHERE (? <> '' AND firebase_uid = ?)
                    OR (? <> '' AND email IS NOT NULL AND email <> '' AND LOWER(TRIM(email)) = ?)
                 ORDER BY (? <> '' AND firebase_uid = ?) DESC, id ASC
                 LIMIT 1"
            );
            $stmt->execute([$uid, $uid, $email, $email, $uid, $uid]);
            $existing = $stmt->fetch(PDO::FETCH_ASSOC) ?: null;
        }

        if (in_array($normRole, self::STAFF_ROLES, true)) {
            if ($existing) {
                $nextHubId = $hubId !== null ? $hubId : ($existing['hub_id'] ?? null);
                $upd = $pdo->prepare(
                    "UPDATE `admin_users`
                     SET firebase_uid = COALESCE(NULLIF(?, ''), firebase_uid),
                         email = COALESCE(NULLIF(?, ''), email),
                         name = COALESCE(NULLIF(?, ''), name),
                         role = ?,
                         hub_id = ?
                     WHERE id = ?"
                );
                $upd->execute([$uid, $email, $name, $normRole, $nextHubId, (int)$existing['id']]);

                // Remove any duplicate staff rows for the same UID or email
                if ($uid !== '' || $email !== '') {
                    $dedup = $pdo->prepare(
                        "DELETE FROM `admin_users`
                         WHERE id <> ?
                           AND (
                               (? <> '' AND firebase_uid = ?)
                               OR (? <> '' AND email IS NOT NULL AND email <> '' AND LOWER(TRIM(email)) = ?)
                           )"
                    );
                    $dedup->execute([(int)$existing['id'], $uid, $uid, $email, $email]);
                }
            } else {
                $ins = $pdo->prepare(
                    "INSERT INTO `admin_users` (firebase_uid, email, name, role, hub_id)
                     VALUES (?, ?, ?, ?, ?)"
                );
                $ins->execute([
                    $uid !== '' ? $uid : ($email !== '' ? $email : ('staff_' . (int)($targetUser['id'] ?? 0))),
                    $email,
                    $name !== '' ? $name : 'Staff User',
                    $normRole,
                    $hubId
                ]);
            }
        } elseif ($uid !== '' || $email !== '') {
            // Demoted to customer or host: remove staff entry so Auth::resolveUser won't re-elevate
            $del = $pdo->prepare(
                "DELETE FROM `admin_users`
                 WHERE (? <> '' AND firebase_uid = ?)
                    OR (? <> '' AND email IS NOT NULL AND email <> '' AND LOWER(TRIM(email)) = ?)"
            );
            $del->execute([$uid, $uid, $email, $email]);
        }
    }

    /**
     * Merges effective role & hub_id from `admin_users` onto a fetched `users` row.
     */
    public static function enrichUserWithStaffRole(array $userRow): array {
        $staff = self::fetchStaffRecord($userRow['firebase_uid'] ?? '', $userRow['email'] ?? '');
        if ($staff && !empty($staff['role'])) {
            $staffRole = strtolower(trim((string)$staff['role']));
            if (in_array($staffRole, self::STAFF_ROLES, true)) {
                $userRow['role'] = $staffRole;
            }
            if (isset($staff['hub_id'])) {
                $userRow['hub_id'] = $staff['hub_id'];
            }
        } elseif (empty($userRow['role']) && self::isBootstrapSuperAdmin($userRow['email'] ?? '')) {
            $userRow['role'] = 'super_admin';
        }
        return $userRow;
    }

    /**
     * Resolves authenticated user from Bearer header, GET token, or cookie.
     * Returns null if unauthenticated or token is invalid without terminating request.
     * @return array|null Current user record from MySQL or null if guest/unauthenticated
     */
    public static function resolveUser(): ?array {
        if (self::$currentUser !== null) {
            return self::$currentUser;
        }

        $candidateTokens = [];

        // Collect all potential Authorization header sources
        $authHeaders = [
            $_SERVER['HTTP_AUTHORIZATION'] ?? '',
            $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '',
            $_SERVER['AUTHORIZATION'] ?? '',
            $_SERVER['HTTP_X_AUTHORIZATION'] ?? '',
            $_SERVER['REDIRECT_HTTP_X_AUTHORIZATION'] ?? '',
            $_SERVER['HTTP_X_FIREBASE_TOKEN'] ?? '',
            $_SERVER['REDIRECT_HTTP_X_FIREBASE_TOKEN'] ?? ''
        ];

        if (function_exists('getallheaders')) {
            $all = getallheaders();
            foreach (['Authorization', 'authorization', 'X-Authorization', 'x-authorization', 'X-Firebase-Token', 'x-firebase-token'] as $k) {
                if (!empty($all[$k])) {
                    $authHeaders[] = $all[$k];
                }
            }
        }

        if (function_exists('apache_request_headers')) {
            $apache = apache_request_headers();
            foreach (['Authorization', 'authorization', 'X-Authorization', 'x-authorization', 'X-Firebase-Token', 'x-firebase-token'] as $k) {
                if (!empty($apache[$k])) {
                    $authHeaders[] = $apache[$k];
                }
            }
        }

        foreach ($authHeaders as $hdr) {
            $hdr = trim((string)$hdr);
            if (!$hdr) continue;
            if (preg_match('/Bearer\s+(.+)$/i', $hdr, $matches)) {
                $candidateTokens[] = trim($matches[1]);
            } else if (substr_count($hdr, '.') === 2) {
                $candidateTokens[] = $hdr;
            }
        }

        // Check GET query params (essential for media streaming, img, iframe, and direct file download)
        if (!empty($_GET['token'])) $candidateTokens[] = trim((string)$_GET['token']);
        if (!empty($_GET['idToken'])) $candidateTokens[] = trim((string)$_GET['idToken']);

        // Check POST, Cookie fallbacks
        if (!empty($_POST['idToken'])) $candidateTokens[] = trim((string)$_POST['idToken']);
        if (!empty($_COOKIE['Kruzly_token'])) $candidateTokens[] = trim((string)$_COOKIE['Kruzly_token']);
        if (!empty($_COOKIE['token'])) $candidateTokens[] = trim((string)$_COOKIE['token']);

        $rawInput = @file_get_contents('php://input');
        if ($rawInput) {
            $jsonData = json_decode($rawInput, true);
            if (is_array($jsonData) && !empty($jsonData['idToken'])) {
                $candidateTokens[] = trim((string)$jsonData['idToken']);
            }
        }

        $candidateTokens = array_values(array_unique(array_filter($candidateTokens)));

        if (empty($candidateTokens)) {
            return null;
        }

        foreach ($candidateTokens as $idToken) {
            try {
                $payload = FirebaseJwtService::verifyIdToken($idToken);
                if (empty($payload['_sig_verified'])) {
                    continue;
                }
                $firebaseUid = $payload['sub'] ?? '';
                if (!$firebaseUid) {
                    continue;
                }

                $email = strtolower(trim($payload['email'] ?? ''));
                $name = trim($payload['name'] ?? ($payload['email'] ? explode('@', $payload['email'])[0] : 'User'));
                $phone = trim($payload['phone_number'] ?? '');

                // 1. Find by firebase_uid
                $user = Database::fetchOne(
                    "SELECT * FROM users WHERE firebase_uid = ? LIMIT 1",
                    [$firebaseUid]
                );

                // 2. If not found by firebase_uid, find by email and link
                if (!$user && !empty($email)) {
                    $user = Database::fetchOne(
                        "SELECT * FROM users WHERE email = ? LIMIT 1",
                        [$email]
                    );
                    if ($user) {
                        try {
                            Database::execute(
                                "UPDATE users SET firebase_uid = ? WHERE id = ?",
                                [$firebaseUid, $user['id']]
                            );
                            $user['firebase_uid'] = $firebaseUid;
                        } catch (Throwable $_) {}
                    }
                }

                self::ensureUsersRoleEnum();

                // Check admin_users table for elevated staff role (super_admin, admin, manager, executive, accountant)
                $staffRecord = self::fetchStaffRecord($firebaseUid, $email);

                $existingUserRole = $user ? strtolower(trim((string)($user['role'] ?? ''))) : '';
                $elevatedRole = null;
                if ($staffRecord && !empty($staffRecord['role'])) {
                    $elevatedRole = strtolower(trim((string)$staffRecord['role']));
                } elseif (!$user && self::isBootstrapSuperAdmin($email)) {
                    // First-time bootstrap only (never overwrite an explicit DB change)
                    $elevatedRole = 'super_admin';
                } elseif ($user && $existingUserRole === '' && self::isBootstrapSuperAdmin($email)) {
                    // Recover only if previous ENUM truncation left users.role empty
                    $elevatedRole = 'super_admin';
                } elseif ($user && in_array($existingUserRole, self::STAFF_ROLES, true)) {
                    // Retain staff role already assigned in users table
                    $elevatedRole = $existingUserRole;
                }

                // If not staff, check if user has approved partner vehicles (host role)
                if (!$elevatedRole) {
                    try {
                        $isHostCar = Database::fetchOne(
                            "SELECT id FROM partner_cars 
                             WHERE (firebase_uid = ? OR (user_email IS NOT NULL AND LOWER(TRIM(user_email)) = ?))
                               AND status = 'approved'
                             LIMIT 1",
                            [$firebaseUid, $email]
                        );
                        if ($isHostCar) {
                            $elevatedRole = 'host';
                        }
                    } catch (Throwable $_) {}
                }

                $initialRole = $elevatedRole ?: 'customer';

                // 3. Auto-provision in MySQL if new user
                if (!$user) {
                    $userEmail = !empty($email) ? $email : ($firebaseUid . '@Kruzly.user');
                    $userName = !empty($name) ? $name : 'Kruzly User';

                    try {
                        $maxRow = Database::fetchOne("SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM users");
                        $nextId = (int)($maxRow['next_id'] ?? 1);
                        Database::execute(
                            "INSERT INTO users (id, firebase_uid, email, name, phone, role, status)
                             VALUES (?, ?, ?, ?, ?, ?, 'active')
                             ON DUPLICATE KEY UPDATE firebase_uid = VALUES(firebase_uid), role = VALUES(role)",
                            [$nextId, $firebaseUid, $userEmail, $userName, $phone ?: null, $initialRole]
                        );
                    } catch (Throwable $e1) {
                        try {
                            Database::execute(
                                "INSERT INTO users (firebase_uid, email, name, phone, role, status)
                                 VALUES (?, ?, ?, ?, ?, 'active')
                                 ON DUPLICATE KEY UPDATE firebase_uid = VALUES(firebase_uid), role = VALUES(role)",
                                [$firebaseUid, $userEmail, $userName, $phone ?: null, $initialRole]
                            );
                        } catch (Throwable $e2) {
                            error_log("[Auth Provisioning Error] " . $e2->getMessage());
                        }
                    }

                    $user = Database::fetchOne(
                        "SELECT * FROM users WHERE firebase_uid = ? OR (email IS NOT NULL AND email != '' AND email = ?) LIMIT 1",
                        [$firebaseUid, $userEmail]
                    );
                    try {
                        require_once __DIR__ . '/../services/KpiService.php';
                        KpiService::syncMetrics(true, false);
                    } catch (Throwable $_) {}
                } elseif ($elevatedRole && strtolower(trim((string)($user['role'] ?? ''))) !== $elevatedRole) {
                    // Automatically synchronize elevated role (super_admin, admin, manager, executive, accountant, host)
                    try {
                        Database::execute("UPDATE users SET role = ? WHERE id = ?", [$elevatedRole, $user['id']]);
                    } catch (Throwable $_) {}
                    $user['role'] = $elevatedRole;
                }

                if ($staffRecord && isset($staffRecord['hub_id'])) {
                    $user['hub_id'] = $staffRecord['hub_id'];
                }

                // 4. Guarantee a valid authenticated user structure
                if (!$user) {
                    $user = [
                        'id' => 0,
                        'firebase_uid' => $firebaseUid,
                        'email' => $email ?: ($firebaseUid . '@Kruzly.user'),
                        'name' => $name ?: 'Kruzly User',
                        'phone' => $phone,
                        'age' => null,
                        'role' => $initialRole,
                        'status' => 'active',
                        'license_status' => 'not_submitted',
                        'aadhar_status' => 'not_submitted',
                        'pan_status' => 'not_submitted'
                    ];
                }

                self::$currentUser = $user;
                return $user;
            } catch (Throwable $e) {
                error_log("[Auth Middleware Token Verification] " . $e->getMessage());
            }
        }

        return null;
    }

    /**
     * Enforces user authentication via Firebase ID Token
     * Resolves and provisions MySQL user record. Sends 401 on failure.
     * @return array Current authenticated user record from MySQL
     */
    public static function requireAuth(): array {
        $user = self::resolveUser();
        if (!$user) {
            sendErrorResponse('Authentication required. Please sign in to continue.', 401);
        }
        if (($user['status'] ?? 'active') !== 'active') {
            sendErrorResponse('Account is deactivated or suspended.', 403);
        }
        return $user;
    }

    /**
     * Enforces role authorization (e.g. admin, manager, executive)
     * Admin accounts automatically have full access to all roles and endpoints.
     * @param string ...$allowedRoles
     * @return array
     */
    public static function requireRole(string ...$allowedRoles): array {
        $user = self::requireAuth();
        $userRole = strtolower($user['role'] ?? 'customer');

        // Admin has universal superuser access to every single feature
        if ($userRole === 'admin' || $userRole === 'super_admin') {
            return $user;
        }

        if (!in_array($userRole, $allowedRoles, true)) {
            sendErrorResponse("Access denied. Required role: " . implode('/', $allowedRoles) . ". Your role: $userRole.", 403);
        }

        return $user;
    }

    /**
     * Optional authentication helper (returns null if unauthenticated without terminating request)
     */
    public static function optionalAuth(): ?array {
        return self::resolveUser();
    }
}
