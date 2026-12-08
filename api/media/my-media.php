<?php
/**
 * api/media/my-media.php
 * GET /api/media/my-media - List current user's uploaded files
 */

declare(strict_types=1);

require_once __DIR__ . '/../middleware/auth.php';

$user = Auth::requireAuth();
$isAdminCaller = in_array(strtolower((string)($user['role'] ?? '')), ['admin', 'super_admin'], true);

$rows = Database::fetchAll(
    "SELECT media_id, category, related_id, original_name, stored_path, mime_type, file_size, created_at
     FROM media
     WHERE firebase_uid = ?
     ORDER BY created_at DESC",
    [$user['firebase_uid']]
);

$files = [];
foreach ($rows as $m) {
    $storedPathNorm = str_replace('\\', '/', (string)($m['stored_path'] ?? ''));
    $relUpper = strtoupper(trim((string)($m['related_id'] ?? '')));
    if (!$isAdminCaller && (str_contains($storedPathNorm, '/service_invoices/') || str_starts_with($relUpper, 'SRV-'))) {
        continue;
    }
    $files[] = [
        'mediaId' => $m['media_id'],
        'category' => $m['category'],
        'relatedId' => $m['related_id'],
        'originalName' => $m['original_name'],
        'mimeType' => $m['mime_type'],
        'fileSize' => (int)$m['file_size'],
        'url' => '/api/media/file.php?id=' . urlencode($m['media_id']),
        'createdAt' => $m['created_at']
    ];
}

sendJsonResponse(['success' => true, 'count' => count($files), 'files' => $files]);
