-- aa-71 sessions in the database, so a deploy or a second instance signs nobody out. Safe to rerun.

CREATE TABLE IF NOT EXISTS sessions (
  session_id VARCHAR(128) NOT NULL PRIMARY KEY,
  -- JSON, never a password or hash
  data TEXT NOT NULL,
  -- outlives the idle limit, so an expired visitor is told why
  expires_at DATETIME NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_sessions_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
