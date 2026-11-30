-- aa-70 where each sign-in attempt came from, so the lockout can count per username and source
-- 45 fits any IPv6 address; NULL when unknown, the attempt is still audited. Safe to rerun.

SET @login_source_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'login_attempts' AND COLUMN_NAME = 'source_ip'
);
SET @login_source_sql := IF(
  @login_source_exists = 0,
  'ALTER TABLE login_attempts ADD COLUMN source_ip VARCHAR(45) NULL',
  'SELECT 1'
);
PREPARE login_source_stmt FROM @login_source_sql;
EXECUTE login_source_stmt;
DEALLOCATE PREPARE login_source_stmt;

SET @login_source_index := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'login_attempts' AND INDEX_NAME = 'idx_login_attempts_username_source'
);
SET @login_source_index_sql := IF(
  @login_source_index = 0,
  'CREATE INDEX idx_login_attempts_username_source ON login_attempts (username, source_ip, attempted_at)',
  'SELECT 1'
);
PREPARE login_source_index_stmt FROM @login_source_index_sql;
EXECUTE login_source_index_stmt;
DEALLOCATE PREPARE login_source_index_stmt;
