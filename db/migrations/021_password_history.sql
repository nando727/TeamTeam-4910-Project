-- aa-79 the only table holding old hashes: bcrypt only, never a password, a few per account
-- (PASSWORD_HISTORY_LIMIT). Safe to rerun.

CREATE TABLE IF NOT EXISTS password_history (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  -- bcrypt, never a password
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_password_history_user (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

-- one-time fill with each account's current hash; LIKE skips the '!no-password-set' placeholder,
-- NOT EXISTS makes it safe to rerun
INSERT INTO password_history (user_id, password_hash)
SELECT u.id, u.password_hash
  FROM users u
 WHERE u.password_hash LIKE '$2%'
   AND NOT EXISTS (SELECT 1 FROM password_history h WHERE h.user_id = u.id);
