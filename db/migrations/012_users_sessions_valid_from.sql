-- aa-13 sessions issued before this are refused; NULL means nothing revoked. Safe to rerun.

SET @sessions_valid_from_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'sessions_valid_from'
);
SET @sessions_valid_from_sql := IF(
  @sessions_valid_from_exists = 0,
  'ALTER TABLE users ADD COLUMN sessions_valid_from DATETIME NULL',
  'SELECT 1'
);
PREPARE sessions_valid_from_stmt FROM @sessions_valid_from_sql;
EXECUTE sessions_valid_from_stmt;
DEALLOCATE PREPARE sessions_valid_from_stmt;
