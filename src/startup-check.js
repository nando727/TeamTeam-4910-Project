const db = require('./db');

// inf-07 at startup, check the database settings are present and the database
// answers, so a configuration problem shows in the log straight away instead
// of on a user's first request. It never stops the app: on failure it says so
// and keeps serving, and /health answers 503 until the database is reachable.
// Only setting names and error codes are logged, never values.
const REQUIRED = ['DB_NAME', 'DB_USER'];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function pingWithin(ms) {
  let timer;
  try {
    return await Promise.race([
      db.query('SELECT 1'),
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function checkDatabase({ attempts = 3, delayMs = 3000, timeoutMs = 5000, log = console } = {}) {
  const missing = REQUIRED.filter(name => !process.env[name]);
  if (missing.length) {
    log.error(`[startup] database check FAILED: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. The app is running, but every page that needs the database will fail.`);
    return false;
  }
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await pingWithin(timeoutMs);
      log.log('[startup] database check OK');
      return true;
    } catch (err) {
      log.error(`[startup] database check attempt ${attempt} of ${attempts} failed: ${err.code || 'ERROR'}`);
      if (attempt < attempts) await sleep(delayMs);
    }
  }
  log.error('[startup] database check FAILED: the app is running but cannot reach the database, and /health answers 503. Check the DB_* settings and that RDS is up.');
  return false;
}

module.exports = { checkDatabase, REQUIRED };
