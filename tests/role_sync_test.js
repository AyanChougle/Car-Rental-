/**
 * tests/role_sync_test.js
 * Verification suite for unified Role Persistence, DB Sync (users <-> admin_users),
 * super_admin ENUM support, and multi-panel access control.
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

console.log("=== KRUZLY ROLE SYNC & MULTI-PANEL ACCESS VERIFICATION SUITE ===");

// Test 1: Schema & Migration SQL include 'super_admin' in users.role and sync users <-> admin_users
{
  const schema = read("database/schema.sql");
  const migration = read("database/migrations/2026_12_07_sync_roles.sql");

  assert(
    schema.includes(
      "`role` ENUM('customer', 'admin', 'super_admin', 'manager', 'executive', 'accountant', 'host')",
    ),
    "schema.sql users.role ENUM must include 'super_admin'",
  );
  assert(
    migration.includes("MODIFY COLUMN `role` ENUM('customer', 'admin', 'super_admin'") &&
      migration.includes("UPDATE `users` u") &&
      migration.includes("INNER JOIN `admin_users` a") &&
      migration.includes("INSERT INTO `admin_users`"),
    "Migration SQL must alter users.role ENUM and reconcile users <-> admin_users",
  );
  console.log("✓ Test 1 Passed: Schema & SQL migration include super_admin and bidirectional sync.");
}

// Test 2: Backend Auth middleware & role.php contract verification
{
  const authPhp = read("api/middleware/auth.php");
  const rolePhp = read("api/users/role.php");
  const indexPhp = read("api/users/index.php");
  const mePhp = read("api/users/me.php");
  const syncPhp = read("api/users/sync.php");

  // auth.php constants, ENUM auto-heal, bootstrap-only fallback
  assert(
    authPhp.includes("ensureUsersRoleEnum()") &&
      authPhp.includes("syncStaffRecordForRole(") &&
      authPhp.includes("enrichUserWithStaffRole("),
    "auth.php must expose ensureUsersRoleEnum, syncStaffRecordForRole, and enrichUserWithStaffRole",
  );
  assert(
    authPhp.includes("'ayan@kruzly.com'") && !authPhp.includes("'ayan@Kruzly.com'"),
    "BOOTSTRAP_SUPER_ADMIN_EMAILS must use lowercase emails matching strtolower($email)",
  );
  assert(
    authPhp.includes("elseif (!$user && self::isBootstrapSuperAdmin($email))"),
    "Bootstrap super_admin list must NOT unconditionally overwrite existing DB user roles",
  );

  // role.php supports PUT/POST/PATCH, runs DDL before transaction, updates both tables + audit_logs
  assert(
    rolePhp.includes("['PUT', 'POST', 'PATCH']"),
    "role.php must accept PUT, POST, and PATCH",
  );
  const ddlIdx = rolePhp.indexOf("Auth::ensureUsersRoleEnum();");
  const txIdx = rolePhp.indexOf("Database::transaction(");
  assert(ddlIdx !== -1 && txIdx !== -1 && ddlIdx < txIdx, "Schema DDL must execute BEFORE Database::transaction");
  assert(
    rolePhp.includes("Auth::syncStaffRecordForRole($pdo, $targetUser") &&
      rolePhp.includes("INSERT INTO `audit_logs`"),
    "role.php must sync admin_users via syncStaffRecordForRole and log to audit_logs",
  );

  // index.php, me.php, sync.php merge admin_users staff roles
  assert(
    indexPhp.includes("FROM admin_users") && indexPhp.includes("$staffMatch"),
    "api/users/index.php must merge admin_users roles",
  );
  assert(
    mePhp.includes("Auth::enrichUserWithStaffRole($freshUser)"),
    "api/users/me.php must enrich profile response with staff role",
  );
  assert(
    syncPhp.includes("Auth::enrichUserWithStaffRole($updated)"),
    "api/users/sync.php must enrich sync response with staff role",
  );
  console.log("✓ Test 2 Passed: Backend Auth middleware and role/user endpoints follow unified sync contract.");
}

// Test 3: PHP basic structural lint check (<?php tag & balanced braces/parens outside strings)
{
  const phpFiles = [
    "api/middleware/auth.php",
    "api/users/role.php",
    "api/users/index.php",
    "api/users/me.php",
    "api/users/sync.php",
  ];
  for (const file of phpFiles) {
    const src = read(file);
    assert(src.trimStart().startsWith("<?php"), `${file} must start with <?php`);
    // Count balanced curly braces coarsely ignoring simple strings/comments
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|\s)\/\/.*$/gm, "")
      .replace(/'(?:\\.|[^'\\])*'/g, "''")
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    const opens = (stripped.match(/\{/g) || []).length;
    const closes = (stripped.match(/\}/g) || []).length;
    assert.strictEqual(opens, closes, `${file} must have balanced curly braces (${opens} vs ${closes})`);
  }
  console.log("✓ Test 3 Passed: Modified PHP files pass structural balance checks.");
}

// Test 4: Verify JS auth.js role behavior cleanly matches DB-first rules + customer/staff panel access
{
  const authJs = read("js/auth.js");
  // Ensure no unconditional syncRes.user.role = "admin" override remains
  assert(
    !authJs.includes('syncRes.user.role = "admin"'),
    "js/auth.js must not overwrite authoritative syncRes.user.role back to 'admin'",
  );

  // Extract isAdminUser + isManagerUser + isExecutiveUser + isAccountantUser logic via vm evaluation
  const match = authJs.match(
    /export function isAdminUser[\s\S]*?export function isAccountantUser[\s\S]*?\n\}/,
  );
  assert(match, "Could not locate role guard functions in js/auth.js");
  const evalCode = match[0].replace(/export\s+function/g, "function");
  const sandbox = {};
  vm.runInNewContext(evalCode, sandbox);

  const { isAdminUser, isManagerUser, isExecutiveUser, isAccountantUser } = sandbox;

  // super_admin & admin get full access across every panel
  for (const r of ["admin", "super_admin", "ADMIN", "Super_Admin"]) {
    const u = { email: "staff@example.com", role: r };
    assert.strictEqual(isAdminUser(u), true, `isAdminUser should be true for ${r}`);
    assert.strictEqual(isManagerUser(u), true, `isManagerUser should be true for ${r}`);
    assert.strictEqual(isExecutiveUser(u), true, `isExecutiveUser should be true for ${r}`);
    assert.strictEqual(isAccountantUser(u), true, `isAccountantUser should be true for ${r}`);
  }

  // Bootstrap fallback only applies when explicit DB role is absent
  assert.strictEqual(isAdminUser({ email: "currentpedatabase@gmail.com" }), true);
  assert.strictEqual(
    isAdminUser({ email: "currentpedatabase@gmail.com", role: "manager" }),
    false,
    "Explicit DB role 'manager' must override bootstrap fallback",
  );
  assert.strictEqual(
    isManagerUser({ email: "currentpedatabase@gmail.com", role: "manager" }),
    true,
  );
  assert.strictEqual(
    isAdminUser({ email: "currentpedatabase@gmail.com", role: "customer" }),
    false,
    "Explicit DB role 'customer' must override bootstrap fallback",
  );
  console.log("✓ Test 4 Passed: Frontend role guards handle super_admin, admin, and explicit DB demotions cleanly.");
}

// Test 5: Admin UI dropdown, Payment RBAC, and unified cache-busting query strings
{
  const adminJs = read("js/admin.js");
  const paymentJs = read("js/payment.js");
  const adminHtml = read("admin.html");
  const paymentHtml = read("payment.html");

  assert(
    adminJs.includes('<option\n                  value="super_admin"') ||
      adminJs.includes('value="super_admin"'),
    "js/admin.js role dropdown must include super_admin option",
  );
  assert(
    adminJs.includes("api.put(`/users/") &&
      adminJs.includes("api.post(`/users/") &&
      adminJs.includes("role-save-status"),
    "js/admin.js role change handler must include POST fallback and inline save feedback",
  );
  assert(
    paymentJs.includes("isAdminUser(user)"),
    "js/payment.js must use isAdminUser(user) so super_admin is also treated as admin",
  );
  assert(
    adminHtml.includes("js/admin.js?v=20261207-v1") &&
      paymentHtml.includes("js/payment.js?v=20261207-v1"),
    "HTML pages must reference bumped script versions",
  );

  // Check zero stale ?v=20261125-v1 references to auth.js remain
  const authImporters = [
    "index.html",
    "js/accounts.js",
    "js/admin-service-records.js",
    "js/admin.js",
    "js/booking.js",
    "js/bookings.js",
    "js/executive.js",
    "js/host-bank.js",
    "js/manager-summary.js",
    "js/manager.js",
    "js/nav-helper.js",
    "js/partner.js",
    "js/payment.js",
    "js/profile.js",
  ];
  for (const f of authImporters) {
    const c = read(f);
    assert(!c.includes("auth.js?v=20261125-v1"), `${f} still references stale auth.js?v=20261125-v1`);
    assert(c.includes("auth.js?v=20261207-v1"), `${f} should reference auth.js?v=20261207-v1`);
  }
  console.log("✓ Test 5 Passed: Admin UI, Payment guard, and cache-busting imports verified.");
}

console.log("\n==================================================");
console.log("ALL ROLE SYNC & ACCESS TESTS PASSED! (100%)");
console.log("==================================================");
