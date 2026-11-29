-- aa-13 milliseconds on the cutoff: in whole seconds a session could survive its own revocation
-- in the same second. Safe to rerun, existing values kept.

SET @needs_ms := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
    AND COLUMN_NAME = 'sessions_valid_from' AND DATETIME_PRECISION <> 3
);
SET @needs_ms_sql := IF(
  @needs_ms = 1,
  'ALTER TABLE users MODIFY COLUMN sessions_valid_from DATETIME(3) NULL',
  'SELECT 1'
);
PREPARE needs_ms_stmt FROM @needs_ms_sql;
EXECUTE needs_ms_stmt;
DEALLOCATE PREPARE needs_ms_stmt;
