const db = require('../db');
const { PASSWORD_HISTORY_LIMIT } = require('./password-policy');

// aa-79 the hashes an account has used, so none can be set again; compared in users/store.js

// called from updateUserPassword, the one place a password is written
async function recordPasswordUsed(userId, passwordHash) {
  await db.query(
    'INSERT INTO password_history (user_id, password_hash) VALUES (?, ?)',
    [userId, passwordHash]
  );
  return forgetBeyondLimit(userId);
}

// keeps the newest PASSWORD_HISTORY_LIMIT; two statements, MySQL refuses LIMIT inside IN (...)
async function forgetBeyondLimit(userId) {
  // one more than the limit, to know whether there's anything to drop
  const newest = await db.query(
    'SELECT id FROM password_history WHERE user_id = ? ORDER BY id DESC LIMIT ?',
    [userId, PASSWORD_HISTORY_LIMIT + 1]
  );
  if (newest.length <= PASSWORD_HISTORY_LIMIT) return 0;
  const oldestKept = newest[PASSWORD_HISTORY_LIMIT - 1].id;
  const result = await db.query(
    'DELETE FROM password_history WHERE user_id = ? AND id < ?',
    [userId, oldestKept]
  );
  return result.affectedRows || 0;
}

// capped by the same limit the pruning uses
async function recentPasswordHashes(userId) {
  const rows = await db.query(
    'SELECT password_hash FROM password_history WHERE user_id = ? ORDER BY id DESC LIMIT ?',
    [userId, PASSWORD_HISTORY_LIMIT]
  );
  return rows.map(row => row.password_hash);
}

module.exports = { recordPasswordUsed, forgetBeyondLimit, recentPasswordHashes };
