<?php
/**
 * api/service-records/index.php
 * STRICT ADMIN-ONLY Vehicle Service & Maintenance Tagging API
 * GET    /api/service-records - List & summarize service records (admin/super_admin only)
 * POST   /api/service-records - Create a new service record (admin/super_admin only)
 * PUT    /api/service-records - Update an existing service record (admin/super_admin only)
 * DELETE /api/service-records - Delete a service record (admin/super_admin only)
 */

declare(strict_types=1);

require_once __DIR__ . '/../middleware/auth.php';
require_once __DIR__ . '/../services/ServiceRecordService.php';

// Strict security boundary: ONLY admin / super_admin can access, tag, edit, or view service records.
$user = Auth::requireRole('admin', 'super_admin');

header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');

ServiceRecordService::ensureTable();

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($method === 'GET') {
    try {
        $filters = [
            'hub_id' => $_GET['hub_id'] ?? null,
            'reg_no' => $_GET['reg_no'] ?? $_GET['regNo'] ?? null,
            'service_type' => $_GET['service_type'] ?? $_GET['serviceType'] ?? null,
            'from' => $_GET['from'] ?? $_GET['from_date'] ?? null,
            'to' => $_GET['to'] ?? $_GET['to_date'] ?? null,
            'search' => $_GET['search'] ?? $_GET['q'] ?? null,
        ];

        $result = ServiceRecordService::listRecords($filters);
        sendJsonResponse([
            'success' => true,
            'count' => count($result['records']),
            'records' => $result['records'],
            'summary' => $result['summary'],
            'vehicleSummary' => $result['vehicle_summary'],
        ]);
    } catch (Throwable $e) {
        error_log('[ServiceRecord GET Error] ' . $e->getMessage());
        sendErrorResponse('Could not load service records.', 500);
    }
}

if ($method === 'POST') {
    $input = json_decode((string)file_get_contents('php://input'), true) ?: $_POST;

    // Allow forwarding update if explicit id/recordId passed
    $editIdentifier = trim((string)($input['recordId'] ?? $input['record_id'] ?? $input['id'] ?? ''));
    if ($editIdentifier !== '') {
        $_GET['id'] = $editIdentifier;
        $_SERVER['REQUEST_METHOD'] = 'PUT';
        require __DIR__ . '/detail.php';
        exit;
    }

    try {
        $data = ServiceRecordService::validateAndPreparePayload($input);
        $recordId = ServiceRecordService::generateRecordId();

        $taggedByUid = (string)($user['firebase_uid'] ?? '');
        $taggedByName = trim((string)($user['name'] ?? '')) ?: 'Admin';
        $taggedByEmail = trim((string)($user['email'] ?? '')) ?: null;

        try {
            $newId = Database::insert(
                "INSERT INTO `service_records` (
                    `record_id`, `vehicle_id`, `car_id`, `car_name`, `reg_no`, `hub_id`,
                    `odometer_km`, `amount`, `service_date`, `service_type`, `note`,
                    `invoice_media_id`, `invoice_url`, `invoice_name`,
                    `tagged_by_uid`, `tagged_by_name`, `tagged_by_email`
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    $recordId,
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
                    $taggedByUid,
                    $taggedByName,
                    $taggedByEmail,
                ]
            );
        } catch (PDOException $e) {
            if ($e->getCode() === '23000' && str_contains($e->getMessage(), 'PRIMARY')) {
                Database::autoHealTable('service_records');
                $newId = Database::insert(
                    "INSERT INTO `service_records` (
                        `record_id`, `vehicle_id`, `car_id`, `car_name`, `reg_no`, `hub_id`,
                        `odometer_km`, `amount`, `service_date`, `service_type`, `note`,
                        `invoice_media_id`, `invoice_url`, `invoice_name`,
                        `tagged_by_uid`, `tagged_by_name`, `tagged_by_email`
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        $recordId,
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
                        $taggedByUid,
                        $taggedByName,
                        $taggedByEmail,
                    ]
                );
            } else {
                throw $e;
            }
        }

        ServiceRecordService::linkMediaRecord($data['invoice_media_id'], $recordId);
        ServiceRecordService::auditLog($user, 'service_record.created', $recordId, [
            'car_name' => $data['car_name'],
            'reg_no' => $data['reg_no'],
            'odometer_km' => $data['odometer_km'],
            'amount' => $data['amount'],
            'service_date' => $data['service_date'],
        ]);

        $created = Database::fetchOne(
            "SELECT sr.*, h.name AS hub_name FROM `service_records` sr LEFT JOIN `hubs` h ON h.id = sr.hub_id WHERE sr.id = ? LIMIT 1",
            [$newId ?: 0]
        ) ?: Database::fetchOne(
            "SELECT sr.*, h.name AS hub_name FROM `service_records` sr LEFT JOIN `hubs` h ON h.id = sr.hub_id WHERE sr.record_id = ? LIMIT 1",
            [$recordId]
        );

        sendJsonResponse([
            'success' => true,
            'message' => 'Service record tagged and saved successfully.',
            'record' => $created ? ServiceRecordService::formatRow($created) : null,
        ], 201);
    } catch (Throwable $e) {
        error_log('[ServiceRecord POST Error] ' . $e->getMessage());
        sendErrorResponse('Could not save service record: ' . $e->getMessage(), 500);
    }
}

if ($method === 'PUT' || $method === 'DELETE') {
    require __DIR__ . '/detail.php';
    exit;
}

sendErrorResponse('Method not allowed.', 405);
