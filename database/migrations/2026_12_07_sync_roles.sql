-- 2026-12-07 Role Sync Migration (Safe & Idempotent)
-- Aligns `users.role` ENUM with `admin_users.role` ('super_admin') and synchronizes both tables.

-- 1. Allow 'super_admin' directly inside users.role
ALTER TABLE `users`
  MODIFY COLUMN `role` ENUM('customer', 'admin', 'super_admin', 'manager', 'executive', 'accountant', 'host') NOT NULL DEFAULT 'customer';

-- 2. Mirror authoritative staff roles from admin_users into users (fixes empty/mismatched users.role)
UPDATE `users` u
INNER JOIN `admin_users` a
  ON (
    a.`firebase_uid` = u.`firebase_uid`
    OR (a.`email` IS NOT NULL AND a.`email` != '' AND LOWER(TRIM(a.`email`)) = LOWER(TRIM(u.`email`)))
  )
SET
  u.`role` = a.`role`,
  u.`updated_at` = CURRENT_TIMESTAMP
WHERE a.`role` IN ('super_admin', 'admin', 'manager', 'executive', 'accountant')
  AND (u.`role` IS NULL OR u.`role` = '' OR LOWER(TRIM(u.`role`)) <> LOWER(TRIM(a.`role`)));

-- 3. Backfill admin_users for any staff account that only existed in users
INSERT INTO `admin_users` (`firebase_uid`, `email`, `name`, `role`)
SELECT
  u.`firebase_uid`,
  LOWER(TRIM(u.`email`)),
  COALESCE(NULLIF(TRIM(u.`name`), ''), 'Staff User'),
  u.`role`
FROM `users` u
LEFT JOIN `admin_users` a
  ON (
    a.`firebase_uid` = u.`firebase_uid`
    OR (a.`email` IS NOT NULL AND a.`email` != '' AND LOWER(TRIM(a.`email`)) = LOWER(TRIM(u.`email`)))
  )
WHERE a.`id` IS NULL
  AND u.`role` IN ('super_admin', 'admin', 'manager', 'executive', 'accountant');
