<?php
/**
 * api/service-records/detail.php
 * STRICT ADMIN-ONLY Single Service Record Endpoint
 * GET    /api/service-records/:id
 * PUT    /api/service-records/:id
 * DELETE /api/service-records/:id
 */

declare(strict_types=1);

require_once __DIR__ . '/../middleware/auth.php';
require_once __DIR__ . '/../services/ServiceRecordService.php';

// Strict security boundary: ONLY admin / super_admin can inspect, edit, or delete service records.
$user = Auth::requireRole('admin', 'super_admin');

header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');

ServiceRecordService::ensureTable();

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$rawInput = $method === 'PUT' || $method === 'POST'
    ? (json_decode((string)file_get_contents('php://input'), true) ?: $_POST)
    : [];

$identifier = trim((string)($_GET['id'] ?? $_GET['recordId'] ?? ($rawInput['recordId'] ?? $rawInput['id'] ?? '')));
if ($identifier === '') {
    sendErrorResponse('Service record ID is required.', 400);
}

$idNum = is_numeric($identifier) ? (int)$identifier : 0;
$existing = Database::fetchOne(
    "SELECT sr.*, h.name AS hub_name
     FROM `service_records` sr
     LEFT JOIN `hubs` h ON h.id = sr.hub_id
     WHERE sr.record_id = ? OR sr.id = ?
     LIMIT 1",
    [$identifier, $idNum]
);

if (!$existing) {
    sendErrorResponse("Service record '$identifier' not found.", 404);
}

if ($method === 'GET') {
    sendJsonResponse([
        'success' => true,
        'record' => ServiceRecordService::formatRow($existing),
    ]);
}

if ($method === 'PUT' || $method === 'POST') {
    try {
        $data = ServiceRecordService::validateAndPreparePayload($rawInput, $existing);
        $oldMediaId = $existing['invoice_media_id'] ?? null;

        Database::execute(
            "UPDATE `service_records`
             SET `vehicle_id` = ?, `car_id` = ?, `car_name` = ?, `reg_no` = ?, `hub_id` = ?,
                 `odometer_km` = ?, `amount` = ?, `service_date` = ?, `service_type` = ?, `note` = ?,
                 `invoice_media_id` = ?, `invoice_url` = ?, `invoice_name` = ?,
                 `updated_at` = CURRENT_TIMESTAMP
             WHERE `id` = ?",
            [
                $data['vehicle_id'],
                $data['car_id'],
                $data['car_name'],
                $data['reg_no'],
                $data['hub_id'],
                $data['odometer_km'],
                $data['amount'],
                $data['service_date'],
                $data['service_type'],
                $data['note'],
                $data['invoice_media_id'],
                $data['invoice_url'],
                $data['invoice_name'],
                (int)$existing['id'],
            ]
        );

        if ($data['invoice_media_id']) {
            ServiceRecordService::linkMediaRecord($data['invoice_media_id'], (string)$existing['record_id']);
        }
        if ($oldMediaId && $oldMediaId !== $data['invoice_media_id']) {
            ServiceRecordService::cleanupInvoiceMedia((string)$oldMediaId);
        }

        ServiceRecordService::auditLog($user, 'service_record.updated', (string)$existing['record_id'], [
            'before' => [
                'car_name' => $existing['car_name'],
                'reg_no' => $existing['reg_no'],
                'odometer_km' => (int)$existing['odometer_km'],
                'amount' => (float)$existing['amount'],
            ],
            'after' => [
                'car_name' => $data['car_name'],
                'reg_no' => $data['reg_no'],
                'odometer_km' => $data['odometer_km'],
                'amount' => $data['amount'],
            ],
        ]);

        $updated = Database::fetchOne(
            "SELECT sr.*, h.name AS hub_name FROM `service_records` sr LEFT JOIN `hubs` h ON h.id = sr.hub_id WHERE sr.id = ? LIMIT 1",
            [(int)$existing['id']]
        );

        sendJsonResponse([
            'success' => true,
            'message' => 'Service record updated successfully.',
            'record' => $updated ? ServiceRecordService::formatRow($updated) : null,
        ]);
    } catch (Throwable $e) {
        error_log('[ServiceRecord PUT Error] ' . $e->getMessage());
        sendErrorResponse('Could not update service record: ' . $e->getMessage(), 500);
    }
}

if ($method === 'DELETE') {
    try {
        $recordId = (string)$existing['record_id'];
        $mediaId = $existing['invoice_media_id'] ?? null;

        Database::execute("DELETE FROM `service_records` WHERE `id` = ?", [(int)$existing['id']]);
        if ($mediaId) {
            ServiceRecordService::cleanupInvoiceMedia((string)$mediaId);
        }

        ServiceRecordService::auditLog($user, 'service_record.deleted', $recordId, [
            'car_name' => $existing['car_name'],
            'reg_no' => $existing['reg_no'],
            'amount' => (float)$existing['amount'],
        ]);

        sendJsonResponse([
            'success' => true,
            'message' => 'Service record deleted successfully.',
            'recordId' => $recordId,
        ]);
    } catch (Throwable $e) {
        error_log('[ServiceRecord DELETE Error] ' . $e->getMessage());
        sendErrorResponse('Could not delete service record: ' . $e->getMessage(), 500);
    }
}

sendErrorResponse('Method not allowed.', 405);
