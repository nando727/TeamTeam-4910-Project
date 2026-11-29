// aa-71 sessions live in MySQL (migration 016), so a deploy or a second instance signs nobody out

const { Store } = require('express-session');
const db = require('../db');
const { idleLimitMs } = require('./session-timeout');

const DEFAULT_ROW_HOURS = 24;
const DEFAULT_PRUNE_MINUTES = 60;

// how long a row is kept, not the session's lifetime (sessionTimeout decides that)
// kept past the idle limit so a returning visitor is told their session expired (aa-6)
function rowLifetimeMs() {
  const hours = Number.parseFloat(process.env.SESSION_ROW_HOURS);
  const safe = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_ROW_HOURS;
  return Math.max(safe * 60 * 60 * 1000, idleLimitMs() * 2);
}

// our cookie has no maxAge, so the row lifetime applies
function expiresAtMs(session) {
  const cookieExpiry = session && session.cookie && session.cookie.expires;
  const parsed = cookieExpiry ? new Date(cookieExpiry).getTime() : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now() + rowLifetimeMs();
}

// expiries stay in SQL (FROM_UNIXTIME, NOW()): a DATETIME read into Node lands in the local zone
const EXPIRES_AT = 'FROM_UNIXTIME(? / 1000)';

class MysqlSessionStore extends Store {
  // every path ends in exactly one done()
  get(sid, done) {
    db.query(
      'SELECT data FROM sessions WHERE session_id = ? AND expires_at > NOW()',
      [sid]
    ).then(rows => {
      if (!rows[0]) return done(null, null);
      let session;
      try {
        session = JSON.parse(rows[0].data);
      } catch (err) {
        // an unreadable row signs the visitor out instead of breaking every request
        return this.destroy(sid, () => done(null, null));
      }
      done(null, session);
    }).catch(done);
  }

  set(sid, session, done) {
    const expiry = expiresAtMs(session);
    db.query(
      `INSERT INTO sessions (session_id, data, expires_at) VALUES (?, ?, ${EXPIRES_AT}) ` +
        `ON DUPLICATE KEY UPDATE data = ?, expires_at = ${EXPIRES_AT}`,
      [sid, JSON.stringify(session), expiry, JSON.stringify(session), expiry]
    ).then(() => done(null)).catch(done);
  }

  touch(sid, session, done) {
    db.query(
      `UPDATE sessions SET expires_at = ${EXPIRES_AT} WHERE session_id = ?`,
      [expiresAtMs(session), sid]
    ).then(() => done(null)).catch(done);
  }

  destroy(sid, done) {
    db.query('DELETE FROM sessions WHERE session_id = ?', [sid])
      .then(() => done(null)).catch(done);
  }
}

// get() already skips expired rows, this just stops the table growing
async function pruneExpiredSessions() {
  const result = await db.query('DELETE FROM sessions WHERE expires_at <= NOW()');
  return (result && result.affectedRows) || 0;
}

function pruneIntervalMs() {
  const minutes = Number.parseFloat(process.env.SESSION_PRUNE_MINUTES);
  const safe = Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_PRUNE_MINUTES;
  return safe * 60 * 1000;
}

// started by server.js, so importing the app in a test leaves no timer running
// a failed sweep is only logged, it must never stop the site serving
function startPruning(log = console) {
  const sweep = () => pruneExpiredSessions().catch(err => {
    log.error('Could not clear expired sessions:', err.message);
  });

  const timer = setInterval(sweep, pruneIntervalMs());
  if (timer.unref) timer.unref();
  // one sweep now, so a deploy tidies up without waiting an hour
  sweep();
  return timer;
}

module.exports = {
  MysqlSessionStore,
  rowLifetimeMs,
  pruneExpiredSessions,
  pruneIntervalMs,
  startPruning,
};
