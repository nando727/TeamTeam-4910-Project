-- aa-36 a phone number on each account, optional
-- Safe to rerun (npm run db:migrate runs every file every time).
SET @has_phone = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'phone');
SET @ddl = IF(@has_phone = 0, 'ALTER TABLE users ADD COLUMN phone VARCHAR(32) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
