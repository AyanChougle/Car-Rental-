<?php
/**
 * api/services/ServiceRecordService.php
 *
 * Admin-only Vehicle Service & Maintenance Record Service.
 * Handles auto-migration of `service_records` table, validation, vehicle linkage,
 * invoice media association, and audit logging.
 */

declare(strict_types=1);

require_once __DIR__ . '/../config/config.php';
require_once __DIR__ . '/../config/database.php';

class ServiceRecordService {
    private static bool $tableVerified = false;

    /**
     * Ensures `service_records` table exists in MySQL with proper indexes and AUTO_INCREMENT.
     */
    public static function ensureTable(): void {
        if (self::$tableVerified) {
            return;
        }

        Database::execute(
            "CREATE TABLE IF NOT EXISTS `service_records` (
                `id` INT AUTO_INCREMENT PRIMARY KEY,
                `record_id` VARCHAR(64) NOT NULL UNIQUE,
                `vehicle_id` INT DEFAULT NULL,
                `car_id` VARCHAR(32) DEFAULT NULL,
                `car_name` VARCHAR(255) NOT NULL,
                `reg_no` VARCHAR(64) NOT NULL,
                `hub_id` INT DEFAULT NULL,
                `odometer_km` INT NOT NULL DEFAULT 0,
                `amount` DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                `service_date` DATE NOT NULL,
                `service_type` VARCHAR(64) NOT NULL DEFAULT 'Periodic Service',
                `note` TEXT DEFAULT NULL,
                `invoice_media_id` VARCHAR(64) DEFAULT NULL,
                `invoice_url` VARCHAR(512) DEFAULT NULL,
                `invoice_name` VARCHAR(255) DEFAULT NULL,
                `tagged_by_uid` VARCHAR(128) NOT NULL,
                `tagged_by_name` VARCHAR(255) DEFAULT NULL,
                `tagged_by_email` VARCHAR(255) DEFAULT NULL,
                `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                INDEX `idx_service_reg_no` (`reg_no`),
                INDEX `idx_service_date` (`service_date`),
                INDEX `idx_service_hub_id` (`hub_id`),
                INDEX `idx_service_tagged_by` (`tagged_by_uid`)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
        );

        self::$tableVerified = true;
    }

    /**
     * Normalizes a registration number for consistent matching and storage.
     */
    public static function normalizeRegNo(string $regNo): string {
        $clean = strtoupper(trim($regNo));
        $clean = preg_replace('/\s+/', '', $clean);
        return (string)$clean;
    }

    /**
     * Resolves linked vehicle metadata from `vehicles` table by registration or ID.
     */
    public static function resolveLinkedVehicle(string $regNo, ?string $carId = null, ?int $vehicleId = null): ?array {
        $normReg = self::normalizeRegNo($regNo);
        $cleanCarId = strtoupper(trim((string)$carId));

        if ($vehicleId !== null && $vehicleId > 0) {
            $row = Database::fetchOne("SELECT id, car_id, reg_no, brand, model, hub_id FROM vehicles WHERE id = ? LIMIT 1", [$vehicleId]);
            if ($row) {
                return $row;
            }
        }

        if ($normReg !== '') {
            $row = Database::fetchOne(
                "SELECT id, car_id, reg_no, brand, model, hub_id FROM vehicles
                 WHERE REPLACE(REPLACE(UPPER(TRIM(reg_no)), '-', ''), ' ', '') = ?
                    OR UPPER(TRIM(reg_no)) = ?
                 LIMIT 1",
                [str_replace('-', '', $normReg), $normReg]
            );
            if ($row) {
                return $row;
            }
        }

        if ($cleanCarId !== '') {
            $row = Database::fetchOne(
                "SELECT id, car_id, reg_no, brand, model, hub_id FROM vehicles WHERE UPPER(TRIM(car_id)) = ? LIMIT 1",
                [$cleanCarId]
            );
            if ($row) {
                return $row;
            }
        }

        return null;
    }

    /**
     * Validates and normalizes request payload for create/update.
     */
    public static function validateAndPreparePayload(array $input, ?array $existing = null): array {
        $regRaw = (string)($input['regNo'] ?? $input['reg_no'] ?? ($existing['reg_no'] ?? ''));
        $regNo = self::normalizeRegNo($regRaw);
        $carIdInput = trim((string)($input['carId'] ?? $input['car_id'] ?? ($existing['car_id'] ?? '')));
        $vehicleIdInput = isset($input['vehicleId']) || isset($input['vehicle_id'])
            ? (int)($input['vehicleId'] ?? $input['vehicle_id'])
            : ($existing['vehicle_id'] ?? null);

        if ($regNo === '') {
            sendErrorResponse('Registration number is required.', 400);
        }

        $linkedVehicle = self::resolveLinkedVehicle($regNo, $carIdInput !== '' ? $carIdInput : null, $vehicleIdInput ? (int)$vehicleIdInput : null);

        $carName = trim((string)($input['carName'] ?? $input['car_name'] ?? ($existing['car_name'] ?? '')));
        if ($carName === '' && $linkedVehicle) {
            $carName = trim(((string)($linkedVehicle['brand'] ?? '')) . ' ' . ((string)($linkedVehicle['model'] ?? '')));
        }
        if ($carName === '') {
            sendErrorResponse('Car name is required.', 400);
        }

        $odoRaw = $input['odometerKm'] ?? $input['odometer_km'] ?? $input['odo'] ?? ($existing['odometer_km'] ?? null);
        if ($odoRaw === null || $odoRaw === '' || !is_numeric($odoRaw) || (float)$odoRaw < 0) {
            sendErrorResponse('Valid service odometer reading (km >= 0) is required.', 400);
        }
        $odometerKm = (int)round((float)$odoRaw);

        $amountRaw = $input['amount'] ?? $input['serviceAmount'] ?? $input['service_amount'] ?? ($existing['amount'] ?? null);
        if ($amountRaw === null || $amountRaw === '' || !is_numeric($amountRaw) || (float)$amountRaw < 0) {
            sendErrorResponse('Valid service amount (>= 0) is required.', 400);
        }
        $amount = round((float)$amountRaw, 2);

        $serviceDateRaw = trim((string)($input['serviceDate'] ?? $input['service_date'] ?? ($existing['service_date'] ?? date('Y-m-d'))));
        $dt = DateTimeImmutable::createFromFormat('Y-m-d', substr($serviceDateRaw, 0, 10));
        if (!$dt || $dt->format('Y-m-d') !== substr($serviceDateRaw, 0, 10)) {
            $parsedTs = strtotime($serviceDateRaw);
            if ($parsedTs === false) {
                sendErrorResponse('Valid service date (YYYY-MM-DD) is required.', 400);
            }
            $serviceDate = date('Y-m-d', $parsedTs);
        } else {
            $serviceDate = $dt->format('Y-m-d');
        }

        $serviceType = trim((string)($input['serviceType'] ?? $input['service_type'] ?? ($existing['service_type'] ?? 'Periodic Service')));
        if ($serviceType === '') {
            $serviceType = 'Periodic Service';
        }
        $serviceType = mb_substr($serviceType, 0, 64);

        $note = trim((string)($input['note'] ?? $input['notes'] ?? ($existing['note'] ?? '')));
        if ($note === '') {
            $note = null;
        }

        $hubIdRaw = $input['hubId'] ?? $input['hub_id'] ?? ($existing['hub_id'] ?? ($linkedVehicle['hub_id'] ?? null));
        $hubId = ($hubIdRaw !== null && $hubIdRaw !== '' && is_numeric($hubIdRaw) && (int)$hubIdRaw > 0) ? (int)$hubIdRaw : null;

        $vehicleId = $linkedVehicle ? (int)$linkedVehicle['id'] : ($vehicleIdInput ? (int)$vehicleIdInput : null);
        $carId = $carIdInput !== '' ? strtoupper($carIdInput) : ($linkedVehicle['car_id'] ?? null);

        $clearInvoice = !empty($input['clearInvoice']) || !empty($input['clear_invoice']);
        if ($clearInvoice) {
            $invoiceMediaId = null;
            $invoiceUrl = null;
            $invoiceName = null;
        } else {
            $invoiceMediaId = trim((string)($input['invoiceMediaId'] ?? $input['invoice_media_id'] ?? ($existing['invoice_media_id'] ?? '')));
            $invoiceUrl = trim((string)($input['invoiceUrl'] ?? $input['invoice_url'] ?? ($existing['invoice_url'] ?? '')));
            $invoiceName = trim((string)($input['invoiceName'] ?? $input['invoice_name'] ?? ($existing['invoice_name'] ?? '')));

            $invoiceMediaId = $invoiceMediaId !== '' ? $invoiceMediaId : null;
            $invoiceUrl = $invoiceUrl !== '' ? $invoiceUrl : ($invoiceMediaId ? '/api/media/file.php?id=' . urlencode($invoiceMediaId) : null);
            $invoiceName = $invoiceName !== '' ? $invoiceName : null;

            // Populate invoice_name from media table if omitted
            if ($invoiceMediaId && !$invoiceName) {
                try {
                    $mRow = Database::fetchOne("SELECT original_name FROM media WHERE media_id = ? LIMIT 1", [$invoiceMediaId]);
                    if ($mRow && !empty($mRow['original_name'])) {
                        $invoiceName = (string)$mRow['original_name'];
                    }
                } catch (Throwable $_) {}
            }
        }

        return [
            'vehicle_id' => $vehicleId,
            'car_id' => $carId,
            'car_name' => mb_substr($carName, 0, 255),
            'reg_no' => mb_substr($regNo, 0, 64),
            'hub_id' => $hubId,
            'odometer_km' => $odometerKm,
            'amount' => $amount,
            'service_date' => $serviceDate,
            'service_type' => $serviceType,
            'note' => $note,
            'invoice_media_id' => $invoiceMediaId,
            'invoice_url' => $invoiceUrl,
            'invoice_name' => $invoiceName,
        ];
    }

    /**
     * Generates a unique human-friendly service record ID.
     */
    public static function generateRecordId(): string {
        return 'SRV-' . date('Ymd') . '-' . strtoupper(bin2hex(random_bytes(3)));
    }

    /**
     * Links uploaded invoice media's related_id to this service record ID.
     */
    public static function linkMediaRecord(?string $mediaId, string $recordId): void {
        if (!$mediaId) {
            return;
        }
        try {
            Database::execute(
                "UPDATE media SET related_id = ? WHERE media_id = ?",
                [$recordId, $mediaId]
            );
        } catch (Throwable $_) {}
    }

    /**
     * Writes an audit trail entry for service record actions.
     */
    public static function auditLog(array $user, string $action, string $recordId, array $details = []): void {
        try {
            Database::execute(
                "INSERT INTO audit_logs (firebase_uid, action, resource_type, resource_id, details, ip_address)
                 VALUES (?, ?, 'service_record', ?, ?, ?)",
                [
                    (string)($user['firebase_uid'] ?? ''),
                    $action,
                    $recordId,
                    json_encode($details, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
                    $_SERVER['REMOTE_ADDR'] ?? null,
                ]
            );
        } catch (Throwable $_) {}
    }

    /**
     * Formats a database row into consistent camelCase + snake_case API response payload.
     */
    public static function formatRow(array $row): array {
        $mediaId = $row['invoice_media_id'] ?? null;
        $invoiceUrl = $row['invoice_url'] ?? ($mediaId ? '/api/media/file.php?id=' . urlencode((string)$mediaId) : null);

        return [
            'id' => (int)($row['id'] ?? 0),
            'recordId' => (string)($row['record_id'] ?? ''),
            'record_id' => (string)($row['record_id'] ?? ''),
            'vehicleId' => isset($row['vehicle_id']) && $row['vehicle_id'] !== null ? (int)$row['vehicle_id'] : null,
            'vehicle_id' => isset($row['vehicle_id']) && $row['vehicle_id'] !== null ? (int)$row['vehicle_id'] : null,
            'carId' => $row['car_id'] ?? null,
            'car_id' => $row['car_id'] ?? null,
            'carName' => (string)($row['car_name'] ?? ''),
            'car_name' => (string)($row['car_name'] ?? ''),
            'regNo' => (string)($row['reg_no'] ?? ''),
            'reg_no' => (string)($row['reg_no'] ?? ''),
            'hubId' => isset($row['hub_id']) && $row['hub_id'] !== null ? (int)$row['hub_id'] : null,
            'hub_id' => isset($row['hub_id']) && $row['hub_id'] !== null ? (int)$row['hub_id'] : null,
            'hubName' => $row['hub_name'] ?? null,
            'odometerKm' => (int)($row['odometer_km'] ?? 0),
            'odometer_km' => (int)($row['odometer_km'] ?? 0),
            'amount' => round((float)($row['amount'] ?? 0), 2),
            'serviceDate' => (string)($row['service_date'] ?? ''),
            'service_date' => (string)($row['service_date'] ?? ''),
            'serviceType' => (string)($row['service_type'] ?? 'Periodic Service'),
            'service_type' => (string)($row['service_type'] ?? 'Periodic Service'),
            'note' => $row['note'] ?? '',
            'invoiceMediaId' => $mediaId,
            'invoice_media_id' => $mediaId,
            'invoiceUrl' => $invoiceUrl,
            'invoice_url' => $invoiceUrl,
            'invoiceName' => $row['invoice_name'] ?? null,
            'invoice_name' => $row['invoice_name'] ?? null,
            'taggedByUid' => (string)($row['tagged_by_uid'] ?? ''),
            'taggedByName' => $row['tagged_by_name'] ?? null,
            'taggedByEmail' => $row['tagged_by_email'] ?? null,
            'createdAt' => (string)($row['created_at'] ?? ''),
            'updatedAt' => (string)($row['updated_at'] ?? ''),
        ];
    }

    /**
     * Fetches filtered service records + summary metrics for Admin Dashboard.
     */
    public static function listRecords(array $filters = []): array {
        self::ensureTable();

        $sql = "SELECT sr.*, h.name AS hub_name
                FROM `service_records` sr
                LEFT JOIN `hubs` h ON h.id = sr.hub_id
                WHERE 1=1";
        $params = [];

        $hubId = isset($filters['hub_id']) && $filters['hub_id'] !== '' && is_numeric($filters['hub_id'])
            ? (int)$filters['hub_id']
            : 0;
        if ($hubId > 0) {
            $sql .= " AND sr.hub_id = ?";
            $params[] = $hubId;
        }

        $regNo = trim((string)($filters['reg_no'] ?? ''));
        if ($regNo !== '' && strtolower($regNo) !== 'all') {
            $norm = self::normalizeRegNo($regNo);
            $sql .= " AND REPLACE(UPPER(sr.reg_no), '-', '') = ?";
            $params[] = str_replace('-', '', $norm);
        }

        $serviceType = trim((string)($filters['service_type'] ?? ''));
        if ($serviceType !== '' && strtolower($serviceType) !== 'all') {
            $sql .= " AND sr.service_type = ?";
            $params[] = $serviceType;
        }

        $from = trim((string)($filters['from'] ?? ''));
        if ($from !== '') {
            $sql .= " AND sr.service_date >= ?";
            $params[] = substr($from, 0, 10);
        }

        $to = trim((string)($filters['to'] ?? ''));
        if ($to !== '') {
            $sql .= " AND sr.service_date <= ?";
            $params[] = substr($to, 0, 10);
        }

        $search = trim((string)($filters['search'] ?? ''));
        if ($search !== '') {
            $term = '%' . $search . '%';
            $sql .= " AND (sr.record_id LIKE ? OR sr.car_name LIKE ? OR sr.reg_no LIKE ? OR sr.note LIKE ? OR sr.service_type LIKE ? OR sr.tagged_by_name LIKE ? OR sr.tagged_by_email LIKE ?)";
            array_push($params, $term, $term, $term, $term, $term, $term, $term);
        }

        $sql .= " ORDER BY sr.service_date DESC, sr.id DESC";

        $rows = Database::fetchAll($sql, $params) ?: [];
        $records = array_map([self::class, 'formatRow'], $rows);

        $curYm = date('Y-m');
        $totalAmount = 0.0;
        $monthAmount = 0.0;
        $uniqueRegs = [];
        $latestOdoByReg = [];

        foreach ($records as $rec) {
            $amt = (float)$rec['amount'];
            $totalAmount += $amt;
            if (str_starts_with((string)$rec['serviceDate'], $curYm)) {
                $monthAmount += $amt;
            }
            $regKey = self::normalizeRegNo((string)$rec['regNo']);
            if ($regKey !== '') {
                $uniqueRegs[$regKey] = true;
                if (!isset($latestOdoByReg[$regKey])) {
                    $latestOdoByReg[$regKey] = [
                        'regNo' => $rec['regNo'],
                        'carName' => $rec['carName'],
                        'odometerKm' => $rec['odometerKm'],
                        'serviceDate' => $rec['serviceDate'],
                        'amount' => $rec['amount'],
                        'serviceCount' => 1,
                        'totalSpent' => $amt,
                    ];
                } else {
                    $latestOdoByReg[$regKey]['serviceCount']++;
                    $latestOdoByReg[$regKey]['totalSpent'] = round($latestOdoByReg[$regKey]['totalSpent'] + $amt, 2);
                    if ($rec['odometerKm'] > $latestOdoByReg[$regKey]['odometerKm']) {
                        $latestOdoByReg[$regKey]['odometerKm'] = $rec['odometerKm'];
                    }
                }
            }
        }

        return [
            'records' => $records,
            'summary' => [
                'total_records' => count($records),
                'total_amount' => round($totalAmount, 2),
                'month_amount' => round($monthAmount, 2),
                'unique_vehicles' => count($uniqueRegs),
                'last_service_date' => $records[0]['serviceDate'] ?? null,
            ],
            'vehicle_summary' => $latestOdoByReg,
        ];
    }

    /**
     * Deletes an associated service invoice media file safely when deleting a service record.
     */
    public static function cleanupInvoiceMedia(?string $mediaId): void {
        if (!$mediaId) {
            return;
        }
        try {
            // Only remove if no other service_records reference this media ID
            $otherRef = Database::fetchOne(
                "SELECT id FROM `service_records` WHERE `invoice_media_id` = ? LIMIT 1",
                [$mediaId]
            );
            if ($otherRef) {
                return;
            }
            $media = Database::fetchOne("SELECT id, stored_path FROM `media` WHERE `media_id` = ? LIMIT 1", [$mediaId]);
            if ($media) {
                $path = (string)($media['stored_path'] ?? '');
                if ($path !== '' && is_file($path)) {
                    @unlink($path);
                }
                Database::execute("DELETE FROM `media` WHERE `media_id` = ?", [$mediaId]);
            }
        } catch (Throwable $_) {}
    }
}
