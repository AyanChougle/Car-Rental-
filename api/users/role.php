<?php
/**
 * api/users/role.php
 * PUT / POST /api/users/:uid/role - Update user role & account status (admin / super_admin only)
 * Synchronizes both `users` and `admin_users` atomically so DB changes and Admin Panel UI never diverge.
 */

declare(strict_types=1);

require_once __DIR__ . '/../middleware/auth.php';

$actor = Auth::requireRole('admin', 'super_admin');
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');
$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'PUT'));
if (!in_array($method, ['PUT', 'POST', 'PATCH'], true)) {
    sendErrorResponse('Method not allowed.', 405);
}

$rawBody = (string)file_get_contents('php://input');
$decoded = $rawBody !== '' ? json_decode($rawBody, true) : null;
$input = is_array($decoded) ? array_merge($_POST, $decoded) : $_POST;

$targetUid = trim((string)($_GET['uid'] ?? $input['uid'] ?? $input['id'] ?? ''));
$role = strtolower(trim((string)($input['role'] ?? '')));
$status = strtolower(trim((string)($input['status'] ?? '')));
$hasHubId = array_key_exists('hub_id', $input) || array_key_exists('hubId', $input);
$rawHubId = $input['hub_id'] ?? ($input['hubId'] ?? null);
$hubId = ($rawHubId !== null && $rawHubId !== '' && is_numeric($rawHubId) && (int)$rawHubId > 0)
    ? (int)$rawHubId
    : null;

if ($targetUid === '') {
    sendErrorResponse('User UID is required.', 400);
}

if ($role === '' && $status === '' && !$hasHubId) {
    sendErrorResponse('At least one field (role, status, or hub_id) is required.', 400);
}

if ($role !== '' && !in_array($role, Auth::VALID_ROLES, true)) {
    sendErrorResponse("Invalid role '$role'.", 400);
}

$validStatuses = ['active', 'disabled', 'suspended', 'pending'];
if ($status !== '' && !in_array($status, $validStatuses, true)) {
    sendErrorResponse("Invalid status '$status'.", 400);
}

// Perform DDL schema checks outside the transaction (MySQL DDL causes implicit commit)
Auth::ensureUsersRoleEnum();
Database::autoHealTable('admin_users');

$numericId = ctype_digit($targetUid) ? (int)$targetUid : 0;
$targetUser = Database::fetchOne(
    "SELECT * FROM `users`
     WHERE firebase_uid = ?
        OR (? > 0 AND id = ?)
        OR (email IS NOT NULL AND email <> '' AND LOWER(TRIM(email)) = LOWER(TRIM(?)))
     LIMIT 1",
    [$targetUid, $numericId, $numericId, $targetUid]
);

if (!$targetUser) {
    sendErrorResponse("User '$targetUid' not found.", 404);
}

$beforeStaff = Auth::fetchStaffRecord($targetUser['firebase_uid'] ?? '', $targetUser['email'] ?? '');
$beforeRole = $beforeStaff['role'] ?? ($targetUser['role'] ?? 'customer');
$beforeStatus = $targetUser['status'] ?? 'active';

$ipAddress = $_SERVER['HTTP_X_FORWARDED_FOR'] ?? $_SERVER['REMOTE_ADDR'] ?? null;

$updatedUser = Database::transaction(function (PDO $pdo) use (
    $targetUser,
    $role,
    $status,
    $hasHubId,
    $hubId,
    $actor,
    $beforeRole,
    $beforeStatus,
    $ipAddress
) {
    $effectiveRole = $role !== '' ? $role : strtolower(trim((string)($targetUser['role'] ?? 'customer')));
    $effectiveStatus = $status !== '' ? $status : strtolower(trim((string)($targetUser['status'] ?? 'active')));

    $upd = $pdo->prepare(
        "UPDATE `users`
         SET role = ?,
             status = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?"
    );
    $upd->execute([$effectiveRole, $effectiveStatus, (int)$targetUser['id']]);

    if ($role !== '' || $hasHubId) {
        $passHubId = $hasHubId ? $hubId : null;
        Auth::syncStaffRecordForRole($pdo, $targetUser, $effectiveRole, $passHubId);
    }

    try {
        $audit = $pdo->prepare(
            "INSERT INTO `audit_logs` (firebase_uid, action, resource_type, resource_id, details, ip_address)
             VALUES (?, 'update_user_role', 'user', ?, ?, ?)"
        );
        $audit->execute([
            (string)($actor['firebase_uid'] ?? 'admin'),
            (string)($targetUser['firebase_uid'] ?: $targetUser['id']),
            json_encode([
                'target_id' => (int)$targetUser['id'],
                'email' => $targetUser['email'] ?? '',
                'before' => ['role' => $beforeRole, 'status' => $beforeStatus],
                'after' => ['role' => $effectiveRole, 'status' => $effectiveStatus],
            ]),
            $ipAddress,
        ]);
    } catch (Throwable $_) {}

    $freshStmt = $pdo->prepare("SELECT * FROM `users` WHERE id = ? LIMIT 1");
    $freshStmt->execute([(int)$targetUser['id']]);
    return $freshStmt->fetch(PDO::FETCH_ASSOC) ?: $targetUser;
});

$updatedUser = Auth::enrichUserWithStaffRole($updatedUser);

try {
    require_once __DIR__ . '/../services/KpiService.php';
    KpiService::syncMetrics(true, false);
} catch (Throwable $_) {}

sendJsonResponse([
    'success' => true,
    'message' => 'User permissions updated.',
    'user' => [
        'id' => $updatedUser['id'],
        'uid' => $updatedUser['firebase_uid'],
        'firebaseUid' => $updatedUser['firebase_uid'],
        'email' => $updatedUser['email'],
        'name' => $updatedUser['name'],
        'role' => $updatedUser['role'],
        'status' => $updatedUser['status'],
        'hubId' => isset($updatedUser['hub_id']) ? (int)$updatedUser['hub_id'] : null,
    ],
]);
