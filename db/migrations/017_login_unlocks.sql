-- aa-72 an unlock is its own row: deleting failures would destroy the audit log, and a fake
-- success would lie in it. Keyed on username, since never-real usernames can lock too. Safe to rerun.

CREATE TABLE IF NOT EXISTS login_unlocks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(64) NOT NULL,
  unlocked_by INT NULL,
  unlocked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_login_unlocks_username (username, unlocked_at),
  FOREIGN KEY (unlocked_by) REFERENCES users(id)
);
