// aa-13 sign out of all sessions: every session issued before the cutoff is refused
// aa-11 the header names the signed-in account on every page
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, formToken, ran, app } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const { revokeSessions, sessionsRevokedSince } = require('../src/users/store');

const ABOUT = { id: 1, team_name: 'F26-Team13', app_version: '1.0.0', release_date: new Date('2026-09-15'), description: 'Driver rewards' };

let db;
beforeEach(async () => { db = await fakeDb({ answers: [['FROM about', () => [ABOUT]]] }); });
afterEach(() => vi.restoreAllMocks());

const tick = () => new Promise(r => setTimeout(r, 3));
const signOutEverywhere = async agent =>
  agent.post('/profile/sign-out-everywhere').type('form').send({ token: formToken(await agent.get('/profile')) });

describe('the cutoff', () => {
  test('nothing is revoked until asked, then only sessions issued before the cutoff, and only for that account', async () => {
    expect(await sessionsRevokedSince(1, 0)).toBe(false);

    const cutoff = await revokeSessions(1);

    expect(await sessionsRevokedSince(1, cutoff - 1)).toBe(true);
    expect(await sessionsRevokedSince(1, 0)).toBe(true);
    expect(await sessionsRevokedSince(1, cutoff + 1)).toBe(false);
    expect(await sessionsRevokedSince(2, 0)).toBe(false);
    expect(await sessionsRevokedSince(999, 0)).toBe(false);
  });

  // a revocation can share a second with a sign-in, so whole seconds would refuse the new session
  test('the database stamps it to the millisecond and compares it in SQL', async () => {
    await revokeSessions(1);
    await sessionsRevokedSince(1, 0);

    expect(ran(db, 'SET sessions_valid_from')[0][0]).toContain('NOW(3)');
    expect(ran(db, 'AS revoked')[0][0]).toContain('FROM_UNIXTIME(? / 1000)');
  });
});

describe('signing out of all sessions', () => {
  test('the profile offers it as a form with an explanation, and a GET changes nothing', async () => {
    const agent = await signIn();
    const page = await agent.get('/profile').expect(200);

    expect(page.text).toContain('action="/profile/sign-out-everywhere"');
    expect(page.text).toMatch(/ends your session everywhere/i);
    await agent.get('/profile/sign-out-everywhere').expect(404);
    expect(db.users[0].sessionsValidFrom).toBe(0);
  });

  test('every device is signed out, told why once, then treated as a stranger, and the cookie is cleared', async () => {
    const laptop = await signIn();
    const phone = await signIn();
    await tick();

    const res = await signOutEverywhere(laptop);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login?reason=everywhere');

    const onPhone = await phone.get('/profile');
    expect(onPhone.headers.location).toBe('/login?reason=everywhere');
    expect(onPhone.headers['set-cookie'].join(';')).toMatch(/connect\.sid=;/);
    expect((await phone.get('/profile')).headers.location).toBe('/login');
    expect((await request(app).get('/login?reason=everywhere')).text).toMatch(/signed out of all sessions/i);
  });

  test('signing in again afterwards works and the new session survives', async () => {
    await signOutEverywhere(await signIn());
    await tick();

    const again = await signIn();
    await again.get('/profile').expect(200);
  });

  test('background requests get JSON instead of a page', async () => {
    const agent = await signIn();
    await tick();
    await revokeSessions(1);

    expect((await agent.post('/session/keep-alive').expect(401)).body.error).toMatch(/all sessions/);
  });

  test('is refused without the form token, and for a signed-out visitor', async () => {
    const agent = await signIn();
    await agent.post('/profile/sign-out-everywhere').type('form').send({}).expect(403);
    await request(app).post('/profile/sign-out-everywhere').type('form').send({}).expect(302).expect('Location', '/login');

    expect(db.users.every(u => u.sessionsValidFrom === 0)).toBe(true);
  });
});

describe('the header names who is signed in', () => {
  test.each([['driver1', 'driver'], ['sponsor1', 'sponsor'], ['admin1', 'admin']])('%s sees their name and role, linked to the profile', async (username, role) => {
    const page = await (await signIn(username)).get('/about').expect(200);

    expect(page.text).toMatch(new RegExp(`site-user__name">\\s*${username}`));
    expect(page.text).toMatch(new RegExp(`site-user__role">\\s*${role}`));
    expect(page.text).toMatch(/class="site-user" href="\/profile"/);
  });

  test('signed out, and after logging out, there is no account in the header', async () => {
    const agent = await signIn();
    await agent.post('/logout').type('form').send({ token: formToken(await agent.get('/profile')) });

    expect((await agent.get('/about')).text).not.toContain('site-user__name');
    expect((await request(app).get('/login')).text).not.toContain('site-user__name');
  });
});
