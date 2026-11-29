// aa-14 repeated failed sign-ins lock the account for a while, aa-15 and say how to get back in
// aa-70 the lock follows the username and source together, with a growing wait per source
// aa-72 an unlock lets the user back in without touching the audit log
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import supertest from 'supertest';
import { fakeDb, attempt, signIn, PASSWORD, ran, app, db as realDb } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const request = () => supertest(app);
const { lockoutPolicy, waitMinutes, lockoutMessage, lockoutGuidance, checkLockout, clearLockout } = require('../src/auth/lockout');

const ATTACKER = '203.0.113.7';
const LAPTOP = '198.51.100.9';
const ENV = ['LOGIN_MAX_FAILURES', 'LOGIN_LOCKOUT_MINUTES', 'LOGIN_FIRST_WAIT_MINUTES'];
const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));

let db;
beforeEach(async () => { ENV.forEach(k => delete process.env[k]); db = await fakeDb(); });
afterEach(() => {
  vi.restoreAllMocks();
  ENV.forEach(k => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
});

// failures planted straight into the fake table, `agoMs` before now
const plant = (count, { username = 'driver1', source = LAPTOP, agoMs = 1000 } = {}) => {
  for (let i = 0; i < count; i += 1) db.attempts.push({ username, source, success: false, at: Date.now() - agoMs });
};

describe('the policy', () => {
  test('defaults to 5 failures, a 1 minute first wait and a 15 minute maximum', () => {
    expect(lockoutPolicy()).toEqual({ maxFailures: 5, lockoutMinutes: 15, firstWaitMinutes: 1 });
  });

  test('can be tuned, nonsense falls back to the defaults, and the first wait never exceeds the maximum', () => {
    Object.assign(process.env, { LOGIN_MAX_FAILURES: '3', LOGIN_LOCKOUT_MINUTES: '0.5', LOGIN_FIRST_WAIT_MINUTES: '2' });
    expect(lockoutPolicy()).toEqual({ maxFailures: 3, lockoutMinutes: 0.5, firstWaitMinutes: 0.5 });

    Object.assign(process.env, { LOGIN_MAX_FAILURES: 'lots', LOGIN_LOCKOUT_MINUTES: '-4', LOGIN_FIRST_WAIT_MINUTES: '' });
    expect(lockoutPolicy()).toEqual({ maxFailures: 5, lockoutMinutes: 15, firstWaitMinutes: 1 });
  });

  test.each([[4, 0], [5, 1], [6, 2], [7, 4], [8, 8], [9, 15], [30, 15]])(
    '%i failures wait %i minutes: nothing below the limit, doubling past it, capped at the maximum',
    (failures, wait) => expect(waitMinutes(failures, lockoutPolicy())).toBe(wait),
  );
});

describe('the message', () => {
  test('says how long is left, offers a reset and warns that retrying restarts the wait', () => {
    const text = lockoutMessage({ minutesRemaining: 3 });
    expect(text).toMatch(/^Too many failed sign-in attempts\. Try again in 3 minutes/);
    expect(text).toContain('reset your password');
    expect(text).toContain('restarts the wait');
    expect(lockoutMessage({ minutesRemaining: 1 })).toContain('1 minute,');
  });

  test('the page guidance gives three ways back in and never says whether the account exists', () => {
    const guide = lockoutGuidance({ minutesRemaining: 2 });
    expect(guide).toMatchObject({ resetPath: '/forgot-password', waitText: 'Wait 2 minutes and try again.' });
    expect(guide.adminText).toMatch(/administrator/);
    expect(JSON.stringify(guide)).not.toMatch(/account (exists|was found)|driver1/i);
  });
});

describe('signing in while locked', () => {
  test('five wrong passwords lock the account: the right one is refused, unchecked, and no session is made', async () => {
    for (let i = 0; i < 5; i += 1) await attempt('driver1', 'wrong', { from: LAPTOP }).expect(401);
    const looked = ran(db, 'FROM users WHERE username').length;

    const page = await attempt('driver1', PASSWORD, { from: LAPTOP }).expect(429);

    expect(page.text).toContain('href="/forgot-password"');
    expect(page.text).toMatch(/role="alert"|aria-live/);
    expect(page.text).toContain('restarts the wait');
    expect(ran(db, 'FROM users WHERE username')).toHaveLength(looked);
    expect(db.attempts.at(-1)).toMatchObject({ username: 'driver1', success: false });
  });

  test('a locked sign-in gets no session, so the homepage stays out of reach', async () => {
    plant(5);
    const agent = supertest.agent(app);
    await agent.post('/login').type('form').set('X-Forwarded-For', LAPTOP).send({ username: 'driver1', password: PASSWORD }).expect(429);

    await agent.get('/profile').expect(302).expect('Location', '/login');
  });

  test('a username that does not exist is told exactly the same thing', async () => {
    plant(5, { username: 'ghost' });
    plant(5);

    const ghost = await attempt('ghost', 'anything', { from: LAPTOP }).expect(429);
    const real = await attempt('driver1', 'anything', { from: LAPTOP }).expect(429);

    expect(ghost.text).toBe(real.text);
  });

  test('the JSON route is locked too and answers with one sentence', async () => {
    plant(5);
    const res = await request().post('/api/login').set('X-Forwarded-For', LAPTOP).send({ username: 'driver1', password: PASSWORD }).expect(429);

    expect(res.body).toEqual({ success: false, error: expect.stringMatching(/^Too many failed sign-in attempts\. Try again in 1 minute,/) });
  });

  test('below the limit nothing changes: the wrong password gets the ordinary error, the right one signs in', async () => {
    plant(3);
    const wrong = await attempt('driver1', 'wrong', { from: LAPTOP }).expect(401);
    expect(wrong.text).not.toContain('Too many failed');

    await attempt('driver1', PASSWORD, { from: LAPTOP }).expect(302);
  });

  test('blank fields are refused before any lockout check', async () => {
    await attempt('', '').expect(400);
    expect(ran(db, 'latest_failure')).toHaveLength(0);
  });
});

describe('how long the lock lasts', () => {
  test('a first lock lifts after its minute', async () => {
    plant(5, { agoMs: 61_000 });
    await attempt('driver1', PASSWORD, { from: LAPTOP }).expect(302);
  });

  test('each further guess doubles the wait, so the sixth failure is still being served a minute later', async () => {
    plant(6, { agoMs: 61_000 });
    const page = await attempt('driver1', PASSWORD, { from: LAPTOP }).expect(429);
    expect(page.text).toContain('Wait 1 minute');
  });

  test('a lock never runs past the maximum, so nobody is locked out for good', async () => {
    plant(40, { agoMs: 15 * 60_000 + 1000 });
    await attempt('driver1', PASSWORD, { from: LAPTOP }).expect(302);
  });

  test('only failures since the last success count', async () => {
    plant(4, { agoMs: 3000 });
    db.attempts.push({ username: 'driver1', source: LAPTOP, success: true, at: Date.now() - 2000 });
    plant(4);
    expect((await checkLockout('driver1', LAPTOP)).locked).toBe(false);
  });

  // the real bug: the newest failure came back as a local datetime, which read hours off
  test('the newest failure is read as epoch milliseconds, in the shape MySQL sends it', async () => {
    vi.mocked(realDb.query).mockImplementationOnce(async () => [{ failures: '5', latest_failure: `${Date.now() - 30_000}.000` }]);

    const lock = await checkLockout('driver1', LAPTOP);

    expect(lock).toMatchObject({ locked: true, minutesRemaining: 1 });
  });
});

describe('aa-70 the lock follows whoever caused it', () => {
  test('the attacker is locked out, while the real user on another address signs in at once', async () => {
    plant(5, { source: ATTACKER });

    await attempt('driver1', PASSWORD, { from: ATTACKER }).expect(429);
    await attempt('driver1', PASSWORD, { from: LAPTOP }).expect(302);
  });

  test("one address's success does not clear another's failures", async () => {
    plant(5, { source: ATTACKER });
    await signIn('driver1', { from: LAPTOP });

    await attempt('driver1', PASSWORD, { from: ATTACKER }).expect(429);
  });

  test('attempts with no known address count against each other, not against everyone', async () => {
    plant(5, { source: null });
    expect((await checkLockout('driver1', null)).locked).toBe(true);
    expect((await checkLockout('driver1', LAPTOP)).locked).toBe(false);
  });
});

describe('which address is recorded', () => {
  test.each([
    ['the client behind the load balancer, not the proxy', '203.0.113.7', '203.0.113.7'],
    ['an IPv4 address mapped into IPv6, in one shape', '::ffff:198.51.100.9', '198.51.100.9'],
    ['an IPv6 client as it is', '2001:db8::42', '2001:db8::42'],
  ])('%s', async (_, sent, stored) => {
    await attempt('driver1', 'wrong', { from: sent }).expect(401);
    expect(db.attempts[0].source).toBe(stored);
  });

  test('every outcome is attributed, including unknown usernames and the JSON route, and fits the column', async () => {
    await attempt('nobody', 'x', { from: ATTACKER });
    await request().post('/api/login').set('X-Forwarded-For', ATTACKER).send({ username: 'driver1', password: PASSWORD });
    await attempt('driver1', 'x', { from: `2001:db8:${'a'.repeat(80)}` });

    expect(db.attempts.map(a => [a.username, a.success])).toEqual([['nobody', false], ['driver1', true], ['driver1', false]]);
    expect(db.attempts[0].source).toBe(ATTACKER);
    expect(db.attempts[2].source.length).toBeLessThanOrEqual(45);
  });
});

describe('aa-72 unlocking', () => {
  test('clears every address for that username at once, and records who did it', async () => {
    plant(5, { source: ATTACKER });
    plant(5, { source: LAPTOP });
    plant(5, { username: 'sponsor1' });

    await clearLockout('driver1', 3);

    await attempt('driver1', PASSWORD, { from: ATTACKER }).expect(302);
    await attempt('sponsor1', PASSWORD, { from: LAPTOP }).expect(429);
    expect(db.unlocks).toEqual([{ username: 'driver1', by: 3, at: expect.any(Number) }]);
  });

  test('does not switch the lockout off: a new run of failures locks again', async () => {
    plant(5);
    await clearLockout('driver1', 3);
    await new Promise(r => setTimeout(r, 5));
    plant(5, { agoMs: 0 });

    expect((await checkLockout('driver1', LAPTOP)).locked).toBe(true);
  });

  test('leaves the audit log as it was: nothing is updated or deleted', async () => {
    plant(5);
    await clearLockout('driver1', 3);

    expect(db.attempts).toHaveLength(5);
    expect(ran(db).filter(([sql]) => /^(UPDATE|DELETE)/.test(sql))).toEqual([]);
  });
});

