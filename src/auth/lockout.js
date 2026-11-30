// aa-14 too many failed sign-ins lock the account for a while
// derived from login_attempts, nothing stored on the user, so a lock expires on its own

const db = require('../db');

const DEFAULT_MAX_FAILURES = 5;
const DEFAULT_LOCKOUT_MINUTES = 15;
const DEFAULT_FIRST_WAIT_MINUTES = 1;

// read per call so a demo can shorten it without a restart
function lockoutPolicy() {
  const maxFailures = Number.parseInt(process.env.LOGIN_MAX_FAILURES, 10);
  const minutes = Number.parseFloat(process.env.LOGIN_LOCKOUT_MINUTES);
  const firstWait = Number.parseFloat(process.env.LOGIN_FIRST_WAIT_MINUTES);
  const lockoutMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_LOCKOUT_MINUTES;
  const firstWaitMinutes = Number.isFinite(firstWait) && firstWait > 0 ? firstWait : DEFAULT_FIRST_WAIT_MINUTES;
  return {
    maxFailures: Number.isInteger(maxFailures) && maxFailures > 0 ? maxFailures : DEFAULT_MAX_FAILURES,
    lockoutMinutes,
    firstWaitMinutes: Math.min(firstWaitMinutes, lockoutMinutes),
  };
}

// aa-70 1, 2, 4, 8, then 15 minutes with the defaults: gentle on a typo, costly for a password list
// 2 ** a huge count is Infinity, and Math.min still returns the cap
function waitMinutes(failures, { maxFailures, lockoutMinutes, firstWaitMinutes }) {
  const failuresPastLimit = failures - maxFailures;
  if (failuresPastLimit < 0) return 0;
  return Math.min(lockoutMinutes, firstWaitMinutes * 2 ** failuresPastLimit);
}

/* failures since the pair's last success and the username's last unlock (aa-72), in MySQL's clock
 * aa-70 keyed on username AND source, so a stranger can't lock the real user out
 * <=> is NULL-safe: attempts with no known source count against each other
 * latest_failure comes back as epoch ms: read as a DATETIME Node puts it in the local zone,
 * which once made a 15 minute lock last 4 hours
*/
async function recentFailureCount(username, source, lockoutMinutes) {
  const rows = await db.query(
    'SELECT COUNT(*) AS failures, UNIX_TIMESTAMP(MAX(attempted_at)) * 1000 AS latest_failure ' +
      'FROM login_attempts ' +
      'WHERE username = ? AND source_ip <=> ? AND success = 0 ' +
      '  AND attempted_at > NOW() - INTERVAL ? MINUTE ' +
      '  AND attempted_at > COALESCE((' +
      '    SELECT MAX(attempted_at) FROM login_attempts s ' +
      '     WHERE s.username = ? AND s.source_ip <=> ? AND s.success = 1' +
      "  ), '1970-01-01 00:00:00') " +
      '  AND attempted_at > COALESCE((' +
      '    SELECT MAX(unlocked_at) FROM login_unlocks u WHERE u.username = ?' +
      "  ), '1970-01-01 00:00:00')",
    [username, source, lockoutMinutes, username, source, username]
  );
  const row = rows[0] || {};
  return {
    failures: Number(row.failures || 0),
    latestFailure: row.latest_failure == null ? null : new Date(Number(row.latest_failure)),
  };
}

// the one place a failure count becomes a lock, so sign-in and the admin list agree
// the window equals the longest wait, so nobody is locked out for good
function lockFrom(failures, latestFailure, policy) {
  const { maxFailures } = policy;
  if (failures < maxFailures || !latestFailure) {
    return { locked: false, failures, maxFailures, waitMinutes: 0, minutesRemaining: 0 };
  }

  const wait = waitMinutes(failures, policy);
  const unlocksAt = latestFailure.getTime() + wait * 60 * 1000;
  const msRemaining = Math.max(0, unlocksAt - Date.now());
  return {
    locked: msRemaining > 0,
    failures,
    maxFailures,
    waitMinutes: wait,
    minutesRemaining: Math.max(1, Math.ceil(msRemaining / 60000)),
  };
}

async function checkLockout(username, source = null) {
  const policy = lockoutPolicy();
  const { failures, latestFailure } = await recentFailureCount(username, source ?? null, policy.lockoutMinutes);
  return lockFrom(failures, latestFailure, policy);
}

// aa-72 who is locked right now, one grouped query for the admin list
// locked from any one source counts, since an unlock clears them all
async function lockedUsernames() {
  const policy = lockoutPolicy();
  const rows = await db.query(
    'SELECT username, COUNT(*) AS failures, UNIX_TIMESTAMP(MAX(attempted_at)) * 1000 AS latest_failure ' +
      'FROM login_attempts a ' +
      'WHERE success = 0 ' +
      '  AND attempted_at > NOW() - INTERVAL ? MINUTE ' +
      '  AND attempted_at > COALESCE((' +
      '    SELECT MAX(attempted_at) FROM login_attempts s ' +
      '     WHERE s.username = a.username AND s.source_ip <=> a.source_ip AND s.success = 1' +
      "  ), '1970-01-01 00:00:00') " +
      '  AND attempted_at > COALESCE((' +
      '    SELECT MAX(unlocked_at) FROM login_unlocks u WHERE u.username = a.username' +
      "  ), '1970-01-01 00:00:00') " +
      'GROUP BY username, source_ip ' +
      'HAVING failures >= ?',
    [policy.lockoutMinutes, policy.maxFailures]
  );

  const locked = new Set();
  for (const row of rows) {
    const latestFailure = row.latest_failure == null ? null : new Date(Number(row.latest_failure));
    if (lockFrom(Number(row.failures || 0), latestFailure, policy).locked) locked.add(row.username);
  }
  return locked;
}

// aa-15 the same wording whether or not the account exists, so neither can be told apart

const RESET_PATH = '/forgot-password';

function minutesLabel(minutesRemaining) {
  const unit = minutesRemaining === 1 ? 'minute' : 'minutes';
  return `${minutesRemaining} ${unit}`;
}

function lockoutMessage({ minutesRemaining }) {
  return `Too many failed sign-in attempts. Try again in ${minutesLabel(minutesRemaining)}, `
    + 'or reset your password. Trying again before then restarts the wait.';
}

function lockoutGuidance({ minutesRemaining }) {
  return {
    summary: 'Too many failed sign-in attempts, so sign-in is blocked for now.',
    minutesRemaining,
    waitText: `Wait ${minutesLabel(minutesRemaining)} and try again.`,
    retryWarning: 'Trying again before then restarts the wait, and each extra attempt makes the next wait longer.',
    resetPath: RESET_PATH,
    resetText: 'Reset your password to sign in right away.',
    adminText: 'If you cannot use a reset link, ask an administrator to help you back in.',
  };
}

/* aa-72 lets a user back in without touching the audit log
 * only failures after the unlock count, so the next run of failures locks again
 * both columns are whole seconds, so a failure in the unlock's own second isn't counted
*/
async function clearLockout(username, adminId = null) {
  await db.query(
    'INSERT INTO login_unlocks (username, unlocked_by) VALUES (?, ?)',
    [username, adminId]
  );
}

module.exports = {
  checkLockout, clearLockout, lockedUsernames, lockoutPolicy, waitMinutes,
  lockoutMessage, lockoutGuidance, RESET_PATH,
};
