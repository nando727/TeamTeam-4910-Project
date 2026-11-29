// aa-71 sessions are kept in MySQL, so a restart or a second server signs nobody out
import { createRequire } from 'node:module';
import { beforeEach, afterEach, afterAll, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

// before the app loads: this file is the one that runs the MySQL store
const restore = vi.hoisted(() => {
  const before = { store: process.env.SESSION_STORE, secret: process.env.SESSION_SECRET };
  process.env.SESSION_STORE = 'mysql';
  process.env.SESSION_SECRET = 'session-store-test-secret';
  return before;
});

const { fakeDb, signIn, formToken, app } = await import('./helpers/harness.js');
const require = createRequire(import.meta.url);
const signature = require('cookie-signature');
const { MysqlSessionStore, rowLifetimeMs, pruneExpiredSessions, pruneIntervalMs, startPruning } = require('../src/auth/session-store');

const ENV = ['SESSION_IDLE_MINUTES', 'SESSION_ROW_HOURS', 'SESSION_PRUNE_MINUTES'];
let db;
let rows;   // the fake sessions table: sid -> { data, expiresAt }

beforeEach(async () => {
  ENV.forEach(k => delete process.env[k]);
  rows = new Map();
  db = await fakeDb({
    answers: [
      ['SELECT data FROM sessions', (sql, [sid]) => {
        const row = rows.get(sid);
        return row && row.expiresAt > Date.now() ? [{ data: row.data }] : [];
      }],
      ['INSERT INTO sessions', (sql, [sid, data, expiresAt]) => { rows.set(sid, { data, expiresAt }); return { affectedRows: 1 }; }],
      ['UPDATE sessions', (sql, [expiresAt, sid]) => { if (rows.has(sid)) rows.get(sid).expiresAt = expiresAt; return {}; }],
      ['DELETE FROM sessions WHERE session_id', (sql, [sid]) => ({ affectedRows: rows.delete(sid) ? 1 : 0 })],
      ['DELETE FROM sessions WHERE expires_at', () => {
        const dead = [...rows].filter(([, r]) => r.expiresAt <= Date.now()).map(([sid]) => sid);
        dead.forEach(sid => rows.delete(sid));
        return { affectedRows: dead.length };
      }],
    ],
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(() => {
  for (const [key, value] of [['SESSION_STORE', restore.store], ['SESSION_SECRET', restore.secret]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

const store = new MysqlSessionStore();
const call = (method, ...args) => new Promise((resolve, reject) => store[method](...args, (err, value) => (err ? reject(err) : resolve(value))));
const cookieFor = sid => `connect.sid=${encodeURIComponent(`s:${signature.sign(sid, process.env.SESSION_SECRET)}`)}`;
const plantSession = (sid, { lastActivity = Date.now(), expiresAt = Date.now() + 60_000 } = {}) => rows.set(sid, {
  expiresAt,
  data: JSON.stringify({ cookie: { path: '/', httpOnly: true }, user: { id: 1, username: 'driver1', role: 'driver' }, lastActivity, issuedAt: Date.now() }),
});

describe('the store', () => {
  test('saves, reads back, touches and destroys a session, with the expiry as epoch milliseconds', async () => {
    await call('set', 'abc', { cookie: {}, user: { id: 1 } });
    expect(await call('get', 'abc')).toMatchObject({ user: { id: 1 } });
    const [, params] = db.queries.find(([sql]) => sql.startsWith('INSERT INTO sessions'));
    expect(params[2]).toBeGreaterThan(Date.now() + 23 * 3600_000);

    await call('touch', 'abc', { cookie: { expires: new Date(Date.now() + 5000).toISOString() } });
    expect(rows.get('abc').expiresAt).toBeLessThan(Date.now() + 6000);

    await call('destroy', 'abc');
    expect(await call('get', 'abc')).toBeNull();
  });

  test('an unreadable row signs the visitor out instead of breaking every page', async () => {
    rows.set('bad', { data: '{not json', expiresAt: Date.now() + 60_000 });
    expect(await call('get', 'bad')).toBeNull();
    expect(rows.has('bad')).toBe(false);
  });

  test('a database failure is passed on, not swallowed', async () => {
    vi.mocked(require('../src/db').query).mockRejectedValueOnce(new Error('db down'));
    await expect(call('get', 'abc')).rejects.toThrow('db down');
  });

  test.each([
    ['a day by default', {}, 24 * 3600_000],
    ['configurable for a demo', { SESSION_ROW_HOURS: '2' }, 2 * 3600_000],
    ['never shorter than two idle windows', { SESSION_ROW_HOURS: '0.01', SESSION_IDLE_MINUTES: '30' }, 60 * 60_000],
    ['the default when set to nonsense', { SESSION_ROW_HOURS: 'forever' }, 24 * 3600_000],
  ])('a row is kept %s', (_, env, ms) => {
    Object.assign(process.env, env);
    expect(rowLifetimeMs()).toBe(ms);
  });
});

describe('the app on the store', () => {
  test('signing in writes the row, with no password anywhere in it', async () => {
    await signIn();
    const [row] = [...rows.values()];
    expect(JSON.parse(row.data).user).toMatchObject({ id: 1, username: 'driver1' });
    expect(row.data).not.toMatch(/password|GoodPass1/i);
  });

  test('a session this process never created is honoured, read fresh each time, and ignored once expired', async () => {
    plantSession('other-server');
    await request(app).get('/profile').set('Cookie', cookieFor('other-server')).expect(200);

    rows.get('other-server').expiresAt = Date.now() - 1;
    await request(app).get('/profile').set('Cookie', cookieFor('other-server')).expect(302);
  });

  test('an idle session still expires, says so, and its row is removed', async () => {
    plantSession('idle', { lastActivity: Date.now() - 31 * 60_000 });
    await request(app).get('/profile').set('Cookie', cookieFor('idle')).expect(302).expect('Location', '/login?expired=1');
    expect(rows.has('idle')).toBe(false);
  });

  test('logging out and signing out everywhere both remove the row', async () => {
    const agent = await signIn();
    await agent.post('/logout').type('form').send({ token: formToken(await agent.get('/profile')) });
    expect(rows.size).toBe(0);

    const again = await signIn();
    await new Promise(r => setTimeout(r, 3));
    await again.post('/profile/sign-out-everywhere').type('form').send({ token: formToken(await again.get('/profile')) });
    expect(rows.size).toBe(0);
  });
});

describe('clearing out expired rows', () => {
  test('expired rows go and live ones stay', async () => {
    plantSession('live');
    plantSession('dead', { expiresAt: Date.now() - 1 });
    expect(await pruneExpiredSessions()).toBe(1);
    expect([...rows.keys()]).toEqual(['live']);
  });

  test('the sweep runs hourly by default, can be tuned, starts at once and does not hold the process open', async () => {
    expect(pruneIntervalMs()).toBe(3600_000);
    process.env.SESSION_PRUNE_MINUTES = '5';
    expect(pruneIntervalMs()).toBe(300_000);

    const timer = startPruning();
    expect(timer.hasRef()).toBe(false);
    clearInterval(timer);
    expect(db.queries.some(([sql]) => sql.startsWith('DELETE FROM sessions WHERE expires_at'))).toBe(true);
  });

  test('a failed sweep is logged, not thrown at whoever is serving requests', async () => {
    const log = { error: vi.fn() };
    vi.mocked(require('../src/db').query).mockRejectedValueOnce(new Error('db down'));
    clearInterval(startPruning(log));
    await new Promise(r => setTimeout(r, 0));
    expect(log.error).toHaveBeenCalledWith('Could not clear expired sessions:', 'db down');
  });
});
