<?php
/**
 * api/users/sync.php
 * POST /api/users/sync - Sync Firebase Auth profile on login
 */

declare(strict_types=1);

require_once __DIR__ . '/../middleware/auth.php';

$user = Auth::requireAuth();
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');
$input = json_decode((string)file_get_contents('php://input'), true) ?: $_POST;



$name = trim((string)($input['name'] ?? ''));
$phone = trim((string)($input['phone'] ?? ''));
$age = isset($input['age']) && $input['age'] !== '' && (int)$input['age'] > 0 ? (int)$input['age'] : null;
$ipAddress = $_SERVER['HTTP_X_FORWARDED_FOR'] ?? $_SERVER['REMOTE_ADDR'] ?? null;

Database::execute(
    "UPDATE users SET
        name = COALESCE(NULLIF(?, ''), name),
        phone = COALESCE(NULLIF(?, ''), phone),
        age = COALESCE(?, age),
        ip_address = COALESCE(?, ip_address),
        updated_at = CURRENT_TIMESTAMP
     WHERE id = ? OR firebase_uid = ? OR (email IS NOT NULL AND email != '' AND email = ?)",
    [$name, $phone, $age, $ipAddress, $user['id'] ?? 0, $user['firebase_uid'] ?? '', $user['email'] ?? '']
);

$updated = Database::fetchOne(
    "SELECT * FROM users WHERE id = ? OR firebase_uid = ? OR (email IS NOT NULL AND email != '' AND email = ?) LIMIT 1",
    [$user['id'] ?? 0, $user['firebase_uid'] ?? '', $user['email'] ?? '']
);
$updated = $updated ? Auth::enrichUserWithStaffRole($updated) : $user;

try {
    require_once __DIR__ . '/../services/KpiService.php';
    KpiService::syncMetrics(true, false);
} catch (Throwable $_) {}

sendJsonResponse([
    'success' => true,
    'message' => 'User synchronized with MySQL database.',
    'user' => $updated
]);

