-- password changes are audited: whose, who did it, how and when, never a password or hash.
-- Safe to rerun.

CREATE TABLE IF NOT EXISTS password_changes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  -- NULL when nobody was signed in (a reset or setup link)
  changed_by_user_id INT NULL,
  -- VARCHAR, so a new way of setting a password needs no migration
  method VARCHAR(32) NOT NULL,
  changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_password_changes_user (user_id, changed_at),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (changed_by_user_id) REFERENCES users(id)
);
