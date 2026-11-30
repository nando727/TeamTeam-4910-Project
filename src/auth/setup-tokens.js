// aa-48 single-use, expiring links for a new user to set their own password
// only the token's SHA-256 is stored, so a database dump can't claim an account

const { randomBytes, createHash } = require('crypto');
const db = require('../db');

const DEFAULT_LINK_HOURS = 48;

function linkLifetimeHours() {
  const hours = Number.parseFloat(process.env.SETUP_LINK_HOURS);
  return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_LINK_HOURS;
}

function hashToken(rawToken) {
  return createHash('sha256').update(rawToken).digest('hex');
}

async function issueSetupToken(userId) {
  const rawToken = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + linkLifetimeHours() * 60 * 60 * 1000);

  await db.query(
    'INSERT INTO setup_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
    [userId, hashToken(rawToken), expiresAt]
  );

  return rawToken;
}

// built from the request, so it works on localhost and the deployed host
function setupLinkFor(req, rawToken) {
  return `${req.protocol}://${req.get('host')}/setup/${rawToken}`;
}

async function findValidToken(rawToken) {
  if (typeof rawToken !== 'string' || rawToken.length === 0) return null;

  const rows = await db.query(
    'SELECT id, user_id, token_hash, expires_at, used_at FROM setup_tokens WHERE token_hash = ?',
    [hashToken(rawToken)]
  );
  const row = rows[0];
  if (!row) return null;
  if (row.used_at) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;
  return row;
}

// false when already spent, so a double submit can't set a password twice
async function consumeToken(tokenId) {
  const result = await db.query(
    'UPDATE setup_tokens SET used_at = NOW() WHERE id = ? AND used_at IS NULL',
    [tokenId]
  );
  return result.affectedRows > 0;
}

// spends every unused link, so a resent one is the only one that works
async function invalidateSetupTokens(userId) {
  const result = await db.query(
    'UPDATE setup_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
    [userId]
  );
  return result.affectedRows || 0;
}

// aa-50 accounts that never finished setup; one created with a password needs a reset instead
async function userIdsAwaitingSetup() {
  const rows = await db.query(
    'SELECT user_id FROM setup_tokens GROUP BY user_id HAVING SUM(used_at IS NOT NULL) = 0'
  );
  return rows.map(row => row.user_id);
}

module.exports = {
  issueSetupToken, setupLinkFor, findValidToken, consumeToken,
  hashToken, linkLifetimeHours, invalidateSetupTokens, userIdsAwaitingSetup,
};
