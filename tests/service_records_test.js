/**
 * tests/service_records_test.js
 * Verification suite for Admin-Only Vehicle Service Records & Invoice Vault.
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const ROOT = path.resolve(__dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

console.log("=== KRUZLY ADMIN-ONLY SERVICE RECORDS VERIFICATION SUITE ===");

// Test 1: Database schema & service layer existence + auto-migration
{
  const schema = read("database/schema.sql");
  assert(schema.includes("CREATE TABLE `service_records`"), "Missing service_records table in schema.sql");
  ["record_id", "car_name", "reg_no", "odometer_km", "amount", "service_date", "note", "invoice_media_id", "invoice_url", "tagged_by_uid"].forEach((col) => {
    assert(schema.includes("`" + col + "`"), `Missing column ${col} in schema.sql`);
  });

  const svc = read("api/services/ServiceRecordService.php");
  assert(svc.includes("CREATE TABLE IF NOT EXISTS `service_records`"), "Missing idempotent ensureTable() migration");
  assert(svc.includes("resolveLinkedVehicle"), "Missing dynamic vehicle linking logic");
  console.log("✓ Test 1 Passed: Schema & ServiceRecordService auto-migration and fields verified.");
}

// Test 2: Strict Admin-only API access control (rejects manager, executive, accountant, customer, guest)
{
  const indexPhp = read("api/service-records/index.php");
  const detailPhp = read("api/service-records/detail.php");

  assert(
    indexPhp.includes("Auth::requireRole('admin', 'super_admin')"),
    "index.php must enforce admin/super_admin only"
  );
  assert(
    detailPhp.includes("Auth::requireRole('admin', 'super_admin')"),
    "detail.php must enforce admin/super_admin only"
  );
  ["manager", "executive", "accountant", "host", "customer"].forEach((nonAdmin) => {
    assert(
      !indexPhp.includes(`'${nonAdmin}'`) && !detailPhp.includes(`'${nonAdmin}'`),
      `Service endpoints must NOT grant access to ${nonAdmin}`
    );
  });

  // Verify admin export only includes service_records for super/admin callers
  const exportPhp = read("api/admin/export.php");
  assert(exportPhp.includes("if ($isSuperAdmin)") && exportPhp.includes("'service_records' => $serviceRecordsExport"), "Export must gate service_records behind $isSuperAdmin");
  console.log("✓ Test 2 Passed: Strict Admin-only RBAC enforced on API & export endpoints.");
}

// Test 3: Invoice Photo Media Vault Isolation
{
  const uploadPhp = read("api/media/upload.php");
  const mediaIdxPhp = read("api/media/index.php");
  const mediaDelPhp = read("api/media/delete.php");
  const myMediaPhp = read("api/media/my-media.php");
  const storagePhp = read("api/services/FileStorageService.php");

  assert(uploadPhp.includes("service_invoice") && uploadPhp.includes("Auth::requireRole('admin', 'super_admin')"), "upload.php must gate service_invoice uploads to Admin");
  assert(mediaIdxPhp.includes("/service_invoices/") && mediaIdxPhp.includes("SRV-"), "media/index.php must filter service_invoice files from non-admins");
  assert(mediaDelPhp.includes("/service_invoices/") && mediaDelPhp.includes("!$isAdmin"), "media/delete.php must block non-admins from deleting service invoices");
  assert(myMediaPhp.includes("/service_invoices/") && myMediaPhp.includes("!$isAdminCaller"), "media/my-media.php must hide service invoices from non-admins");
  assert(storagePhp.includes("Access denied. Admin privileges required to view service invoice files."), "FileStorageService::streamMedia must block non-admin invoice viewing");
  assert(storagePhp.includes("'service_invoice', 'service_invoices' => 'invoice'"), "FileStorageService must map service_invoice into valid media ENUM ('invoice')");
  console.log("✓ Test 3 Passed: Uploaded service invoice photos are isolated to Admin-only viewing/upload/delete.");
}

// Test 4: Admin Panel HTML Form & Dynamic JS Module Wiring
{
  const html = read("admin.html");
  [
    'data-tab="tab-service-records"',
    'id="tab-service-records"',
    'id="serviceVehicleSelect"',
    'id="serviceCarNameInput"',
    'id="serviceRegNoInput"',
    'id="serviceOdoInput"',
    'id="serviceAmountInput"',
    'id="serviceDateInput"',
    'id="serviceTypeSelect"',
    'id="serviceNoteInput"',
    'id="serviceInvoiceFileInput"',
    'id="serviceRecordsTableWrap"',
  ].forEach((token) => {
    assert(html.includes(token), `Missing ${token} in admin.html`);
  });

  // Confirm manager.html, executive.html, accounts.html do NOT expose service records
  ["manager.html", "executive.html", "accounts.html"].forEach((page) => {
    const content = read(page);
    assert(!content.includes("tab-service-records") && !content.includes("serviceRecordsTableWrap"), `${page} must NOT contain admin service records panel`);
  });

  const adminJs = read("js/admin.js");
  assert(adminJs.includes("admin-service-records.js"), "admin.js must import admin-service-records.js");
  assert(adminJs.includes("initialiseServiceRecords("), "admin.js must initialize service records");
  assert(adminJs.includes("loadServiceRecords()"), "admin.js must load/sync service records");

  const svcJs = read("js/admin-service-records.js");
  assert(svcJs.includes("isAdminUser"), "admin-service-records.js must verify isAdminUser");
  assert(svcJs.includes("/service-records/index.php") && svcJs.includes("/service-records/detail.php"), "admin-service-records.js must use direct case-safe PHP endpoints");
  assert(svcJs.includes('category", "service_invoice"'), "admin-service-records.js must tag uploads as service_invoice");
  console.log("✓ Test 4 Passed: Admin HTML form, dynamic fleet link, invoice upload, and non-admin UI exclusion verified.");
}

// Test 5: Routing & .htaccess verification
{
  const htaccess = read("api/.htaccess");
  assert(htaccess.includes("service-records/index.php") && htaccess.includes("service-records/detail.php"), "Missing service-records rewrite rules in api/.htaccess");

  const apiJs = read("js/kruizly-api.js");
  assert(apiJs.includes('"service-records": "/service-records/index.php"'), "Missing service-records route map in kruizly-api.js");
  console.log("✓ Test 5 Passed: API rewrite rules & client router verified.");
}

console.log("\n==================================================");
console.log("ALL SERVICE RECORDS TESTS PASSED! (100%)");
console.log("==================================================");
