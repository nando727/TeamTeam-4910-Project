// aa-5 an idle session expires, aa-6 the login page says why
// aa-12 signed-in pages warn before expiry and can keep the session alive
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, app } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const { idleLimitMs, warningLeadMs } = require('../src/auth/session-timeout');

const ENV = ['SESSION_IDLE_MINUTES', 'SESSION_WARNING_MINUTES'];
const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
// the clock is faked, never waited on: these used to sleep and failed under load
const later = ms => vi.setSystemTime(Date.now() + ms);
const MINUTE = 60_000;

beforeEach(async () => {
  ENV.forEach(k => delete process.env[k]);
  vi.useFakeTimers({ toFake: ['Date'] });
  await fakeDb();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  ENV.forEach(k => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
});

describe('aa-5 idle expiry', () => {
  test('activity slides the 30 minute window, so a busy user stays signed in', async () => {
    const agent = await signIn();
    for (let i = 0; i < 3; i += 1) {
      later(20 * MINUTE);
      await agent.get('/profile').expect(200);
    }
  });

  test('past the limit the session is destroyed: a page goes to the login page once, then as a stranger', async () => {
    const agent = await signIn();
    later(31 * MINUTE);

    await agent.get('/profile').expect(302).expect('Location', '/login?expired=1');
    await agent.get('/profile').expect(302).expect('Location', '/login');
  });

  test('an API request past the limit gets JSON, not a redirect', async () => {
    const agent = await signIn();
    later(31 * MINUTE);

    const res = await agent.get('/api/profile').expect(401);
    expect(res.body.error).toContain('expired');
  });
});

describe('aa-6 the login page explains', () => {
  test.each([['30', '30 minutes'], ['0.25', '15 seconds']])('an idle window of %s minutes reads "%s"', async (minutes, label) => {
    process.env.SESSION_IDLE_MINUTES = minutes;
    const page = await request(app).get('/login?expired=1').expect(200);
    expect(page.text).toContain(`You were signed out after ${label} of inactivity.`);
  });

  test('a normal visit shows no explanation', async () => {
    expect((await request(app).get('/login')).text).not.toContain('signed out after');
  });
});

describe('aa-12 the warning and keep-alive', () => {
  test('signed-in pages carry the timings and the script, signed-out pages neither', async () => {
    const page = await (await signIn()).get('/profile');
    const remaining = Number(page.text.match(/data-session-remaining="(\d+)"/)[1]);

    expect(remaining).toBe(30 * MINUTE);
    expect(page.text).toContain(`data-session-warning="${5 * MINUTE}"`);
    expect(page.text).toContain('/session-warning.js');
    const login = (await request(app).get('/login')).text;
    expect(login).not.toContain('data-session-remaining');
    expect(login).not.toContain('/session-warning.js');
  });

  test.each([
    ['defaults to 5 minutes', {}, 5 * MINUTE],
    ['can be configured', { SESSION_WARNING_MINUTES: '2' }, 2 * MINUTE],
    ['never exceeds half the idle window', { SESSION_IDLE_MINUTES: '1', SESSION_WARNING_MINUTES: '5' }, MINUTE / 2],
    ['falls back on nonsense', { SESSION_WARNING_MINUTES: 'soon' }, 5 * MINUTE],
  ])('the warning lead %s', (_, env, lead) => {
    Object.assign(process.env, env);
    expect(warningLeadMs()).toBe(lead);
  });

  test('keep-alive extends the session and reports the new window', async () => {
    const agent = await signIn();
    later(25 * MINUTE);

    const res = await agent.post('/session/keep-alive').expect(200);
    expect(res.body).toMatchObject({ remainingMs: idleLimitMs(), warningMs: warningLeadMs() });
    later(25 * MINUTE);
    await agent.get('/profile').expect(200);
  });

  test('an expired session cannot be revived, and a signed-out visitor gets 401 not a redirect', async () => {
    const agent = await signIn();
    later(31 * MINUTE);

    expect((await agent.post('/session/keep-alive').expect(401)).body.error).toMatch(/expired/i);
    await request(app).post('/session/keep-alive').expect(401);
  });

  test('the script takes its timings from the page, asks the server, and is accessible', () => {
    const script = readFileSync(new URL('../public/session-warning.js', import.meta.url), 'utf8');

    expect(script).toContain('data-session-remaining');
    expect(script).not.toMatch(/\b(5|30)\s*\*\s*60\s*\*\s*1000\b/);
    expect(script).toContain('/session/keep-alive');
    expect(script).toContain("credentials: 'same-origin'");
    expect(script).toMatch(/if \(!Number\.isFinite\(remainingMs\)/);
    expect(script).toContain("'alertdialog'");
    expect(script).toMatch(/<button type="button"/);
  });
});
