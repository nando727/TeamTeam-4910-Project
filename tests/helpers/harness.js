// shared fake database and sign-in helpers for the auth, session, password and audit tests
/*
 * not a test file: vitest only runs tests/**\/*.test.js
 * the fake keeps state (users, sign-in attempts, unlocks, password history, audit rows)
 *   and answers the statements every signed-in request runs. A file adds its own with
 *   `answers`, and anything unknown throws, so a new or misspelled query fails loudly
 * sign-in attempts are counted the way the real lockout query counts them, so
 *   lockout tests go through the real routes
*/
import { createRequire } from 'node:module';
import { vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../../src/db');
const { hashPassword } = require('../../src/auth/password');
const { app } = require('../../src/app');

export const PASSWORD = 'GoodPass1!';
export { app, db };

let sharedHash;
export const passwordHash = async () => (sharedHash ??= await hashPassword(PASSWORD));

export const USERS = {
  driver1: { id: 1, name: 'Dee Driver', email: 'dee@example.com', username: 'driver1', role: 'driver', status: 'active', sponsor_id: null, phone: null },
  sponsor1: { id: 2, name: 'Sam Sponsor', email: 'sam@example.com', username: 'sponsor1', role: 'sponsor', status: 'active', sponsor_id: 7, phone: null },
  admin1: { id: 3, name: 'Ada Admin', email: 'ada@example.com', username: 'admin1', role: 'admin', status: 'active', sponsor_id: null, phone: null },
};

const matches = (match, sql) => (typeof match === 'function' ? match(sql) : sql.includes(match));

/*
 * fakeDb({ users, answers }) mocks db.query and returns the tables it keeps
 * users: rows by username (defaults to USERS, every one with the shared password)
 * answers: [[match, (sql, params, tables) => result], ...], tried before the built-ins
*/
export async function fakeDb({ users = USERS, answers = [] } = {}) {
  const hash = await passwordHash();
  const t = {
    users: Object.values(users).map(u => ({ password_hash: hash, sessionsValidFrom: 0, ...u })),
    attempts: [],   // { username, success, source, at }
    unlocks: [],    // { username, by, at }
    history: [],    // { id, user_id, password_hash }
    audit: [],      // { type, actorId, subjectId, sponsorId, detail }
    resets: [],     // reset links
    setups: [],     // setup links
    queries: [],    // every [sql, params], for asserting what ran
  };
  const spend = rows => {
    const live = rows.filter(r => !r.used);
    live.forEach(r => { r.used = true; });
    return { affectedRows: live.length };
  };
  const byId = id => t.users.find(u => u.id === Number(id));
  // MySQL's default collation ignores case, so usernames match whatever the capitals
  const byName = name => t.users.find(u => u.username.toLowerCase() === String(name).toLowerCase());
  const row = u => (u ? [{ ...u }] : []);

  // failures for one username and source since that pair's last success and the last unlock
  const failuresFor = (username, source, minutes) => {
    const since = Date.now() - minutes * 60000;
    const pair = t.attempts.filter(a => a.username === username && a.source === source);
    const lastSuccess = Math.max(0, ...pair.filter(a => a.success).map(a => a.at));
    const lastUnlock = Math.max(0, ...t.unlocks.filter(u => u.username === username).map(u => u.at));
    return pair.filter(a => !a.success && a.at > since && a.at > lastSuccess && a.at > lastUnlock);
  };
  const tally = list => ({ failures: list.length, latest_failure: list.length ? Math.max(...list.map(a => a.at)) : null });

  const builtIns = [
    ['GROUP BY username, source_ip', (sql, [minutes, max]) => {
      const pairs = new Map(t.attempts.map(a => [`${a.username}\n${a.source}`, a]));
      return [...pairs.values()]
        .map(a => ({ username: a.username, ...tally(failuresFor(a.username, a.source, minutes)) }))
        .filter(r => r.failures >= max);
    }],
    ['latest_failure', (sql, [username, source, minutes]) => [tally(failuresFor(username, source, minutes))]],
    ['INSERT INTO login_attempts', (sql, [username, success, source]) => {
      t.attempts.push({ username, success: Boolean(success), source, at: Date.now() });
      return { insertId: t.attempts.length };
    }],
    ['INSERT INTO login_unlocks', (sql, [username, by]) => {
      t.unlocks.push({ username, by, at: Date.now() });
      return { insertId: t.unlocks.length };
    }],
    ['sessions_valid_from > FROM_UNIXTIME', (sql, [ms, id]) => [{ revoked: (byId(id)?.sessionsValidFrom || 0) > ms ? 1 : 0 }]],
    ['UPDATE users SET sessions_valid_from', (sql, [id]) => {
      const u = byId(id);
      if (u) u.sessionsValidFrom = Date.now();
      return { affectedRows: u ? 1 : 0 };
    }],
    ['AS cutoff_ms FROM users', (sql, [id]) => [{ cutoff_ms: byId(id)?.sessionsValidFrom || null }]],
    ['UPDATE users SET password_hash', (sql, [newHash, id]) => {
      const u = byId(id);
      if (u) u.password_hash = newHash;
      return { affectedRows: u ? 1 : 0 };
    }],
    ['INSERT INTO password_history', (sql, [userId, h]) => {
      t.history.push({ id: t.history.length + 1, user_id: userId, password_hash: h });
      return { insertId: t.history.length };
    }],
    ['SELECT password_hash FROM password_history', (sql, [userId, limit]) =>
      t.history.filter(r => r.user_id === userId).reverse().slice(0, limit).map(r => ({ password_hash: r.password_hash }))],
    ['SELECT id FROM password_history', (sql, [userId, limit]) =>
      t.history.filter(r => r.user_id === userId).reverse().slice(0, limit).map(r => ({ id: r.id }))],
    ['DELETE FROM password_history', (sql, [userId, below]) => {
      const before = t.history.length;
      t.history = t.history.filter(r => r.user_id !== userId || r.id >= below);
      return { affectedRows: before - t.history.length };
    }],
    ['INSERT INTO audit_events', (sql, [type, actorId, subjectId, sponsorId, detail]) => {
      t.audit.push({ type, actorId, subjectId, sponsorId, detail });
      return { insertId: t.audit.length };
    }],
    // reset links: { id, user_id, token_hash, expires, used, created }
    ['COUNT(*) AS requests FROM password_resets', (sql, [userId, minutes]) =>
      [{ requests: t.resets.filter(r => r.user_id === userId && r.created > Date.now() - minutes * 60000).length }]],
    ['INSERT INTO password_resets', (sql, [userId, tokenHash, minutes]) => {
      t.resets.push({ id: t.resets.length + 1, user_id: userId, token_hash: tokenHash, expires: Date.now() + minutes * 60000, used: false, created: Date.now() });
      return { insertId: t.resets.length };
    }],
    ['FROM password_resets r', (sql, [tokenHash]) => t.resets
      .filter(r => r.token_hash === tokenHash && !r.used && r.expires > Date.now())
      .map(r => ({ id: r.id, userId: r.user_id, username: byId(r.user_id).username, status: byId(r.user_id).status }))],
    ['UPDATE password_resets SET used_at = NOW() WHERE id', (sql, [id]) => spend(t.resets.filter(r => r.id === id && r.expires > Date.now()))],
    ['UPDATE password_resets SET used_at = NOW() WHERE user_id', (sql, [userId]) => spend(t.resets.filter(r => r.user_id === userId))],
    // setup links: { id, user_id, token_hash, expires_at, used }
    ['INSERT INTO setup_tokens', (sql, [userId, tokenHash, expiresAt]) => {
      t.setups.push({ id: t.setups.length + 1, user_id: userId, token_hash: tokenHash, expires_at: expiresAt, used: false });
      return { insertId: t.setups.length };
    }],
    ['FROM setup_tokens WHERE token_hash', (sql, [tokenHash]) => t.setups
      .filter(s => s.token_hash === tokenHash).map(s => ({ ...s, used_at: s.used ? new Date() : null }))],
    ['UPDATE setup_tokens SET used_at = NOW() WHERE id', (sql, [id]) => spend(t.setups.filter(s => s.id === id))],
    ['UPDATE setup_tokens SET used_at = NOW() WHERE user_id', (sql, [userId]) => spend(t.setups.filter(s => s.user_id === userId))],
    ['SELECT user_id FROM setup_tokens', () => [...new Set(t.setups.map(s => s.user_id))]
      .filter(id => t.setups.filter(s => s.user_id === id).every(s => !s.used)).map(user_id => ({ user_id }))],
    ['FROM email_changes', () => []],
    ['FROM users WHERE username', (sql, [name]) => row(byName(name))],
    ['FROM users WHERE id', (sql, [id]) => row(byId(id))],
    ['SELECT id FROM users WHERE email', (sql, [email]) => row(t.users.find(u => u.email === email))],
  ];

  vi.spyOn(db, 'query').mockImplementation(async (sql, params = []) => {
    t.queries.push([sql, params]);
    for (const [match, answer] of [...answers, ...builtIns]) {
      if (matches(match, sql)) return answer(sql, params, t);
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
  return t;
}

// a signed-in agent; `from` sets the client address the app sees
export async function signIn(username = 'driver1', { password = PASSWORD, from } = {}) {
  const agent = request.agent(app);
  const post = agent.post('/login').type('form');
  if (from) post.set('X-Forwarded-For', from);
  await post.send({ username, password }).expect(302);
  return agent;
}

// one sign-in attempt from a fresh browser
export function attempt(username, password, { from } = {}) {
  const post = request(app).post('/login').type('form');
  if (from) post.set('X-Forwarded-For', from);
  return post.send({ username, password });
}

export const formToken = page => {
  const found = page.text.match(/name="token" value="([^"]+)"/);
  if (!found) throw new Error('no form token on the page');
  return found[1];
};

// the statements that ran, optionally only those containing `text`
export const ran = (t, text) => t.queries.filter(([sql]) => !text || sql.includes(text));
