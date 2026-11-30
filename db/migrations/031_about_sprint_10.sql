-- the About page needs Product Name too, and its row updated every sprint
-- Safe to rerun: the column is added once, and the row only moves forward in time
SET @has_product := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'about' AND COLUMN_NAME = 'product_name');
SET @ddl := IF(@has_product = 0,
  "ALTER TABLE about ADD COLUMN product_name VARCHAR(255) NOT NULL DEFAULT 'Good Driver Incentive Program' AFTER team_name",
  'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

UPDATE about SET app_version = '10.0', release_date = '2026-11-29' WHERE release_date < '2026-11-29';
