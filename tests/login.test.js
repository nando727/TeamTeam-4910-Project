// aa-1 sign in with a username and password, never a user type, aa-19 Enter submits
// aa-3 one generic error, aa-10 then back to the page that was asked for, aa-16 show/hide password
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, attempt, PASSWORD, ran, app } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const { safeReturnPath } = require('../src/auth/return-to');

let db;
beforeEach(async () => { db = await fakeDb(); });
afterEach(() => vi.restoreAllMocks());

const user = name => db.users.find(u => u.username === name);
const script = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');

describe('the login page', () => {
  test('a plain POST form with required username and password, no user type, and nothing intercepting Enter', async () => {
    const page = (await request(app).get('/login').expect(200)).text;

    expect(page).toMatch(/<form[^>]*method="POST"[^>]*action="\/login"|<form[^>]*action="\/login"[^>]*method="POST"/i);
    expect(page).toMatch(/name="username"[^>]*required|required[^>]*name="username"/);
    expect(page).toMatch(/name="password"[^>]*required|required[^>]*name="password"/);
    expect(page).toMatch(/<button[^>]*type="submit"/i);
    expect(page).not.toMatch(/name="(role|type|user_?type)"|<select/i);
    expect(page).not.toMatch(/onkeydown|onkeypress|onsubmit/i);
    expect(script('password-toggle.js')).not.toMatch(/addEventListener\('(keydown|keypress|keyup|submit)'/);
  });

  test('the Show/Hide control enhances a normal password field with a button that cannot submit', async () => {
    const page = (await request(app).get('/login')).text;
    const toggle = script('password-toggle.js');

    expect(page).toMatch(/<input[^>]*id="password"[^>]*type="password"/);
    expect(page).toMatch(/id="password"[^>]*data-toggle-visibility|data-toggle-visibility[^>]*id="password"/s);
    expect(page).toContain('/password-toggle.js');
    expect(toggle).toMatch(/button\.type\s*=\s*'button'/);
    expect(toggle).toContain('aria-pressed');
    expect(toggle).toContain('input[type="password"][data-toggle-visibility]');
    await request(app).get('/password-toggle.js').expect(200).expect('Content-Type', /javascript/);
  });
});

describe('signing in', () => {
  test('valid credentials go to the homepage and record a success', async () => {
    await attempt('driver1', PASSWORD).expect(302).expect('Location', '/');
    expect(db.attempts).toEqual([expect.objectContaining({ username: 'driver1', success: true })]);
  });

  test.each(['DRIVER1', 'Driver1'])('the username ignores capitals: %s signs in, and is passed on as typed', async (typed) => {
    await attempt(typed, PASSWORD).expect(302);
    expect(ran(db, 'FROM users WHERE username').at(-1)[1]).toEqual([typed]);
  });

  test('a wrong password and an unknown username get the same generic error, and both are recorded', async () => {
    const wrong = await attempt('driver1', 'nope').expect(401);
    const unknown = await attempt('nobody', 'nope').expect(401);

    expect(wrong.text).toContain('Incorrect username or password.');
    expect(unknown.text).toContain('Incorrect username or password.');
    expect(db.attempts.map(a => a.success)).toEqual([false, false]);
  });

  test('blank fields are refused without a database lookup', async () => {
    const page = await attempt('', '').expect(400);
    expect(page.text).toContain('Please enter both a username and a password.');
    expect(ran(db, 'FROM users')).toEqual([]);
  });

  test.each([
    ['disabled', 'This account is disabled. Contact your sponsor or an administrator'],
    ['revoked', 'This account has been revoked.'],
  ])('a %s account is refused with its reason, recorded as a failure', async (status, message) => {
    user('driver1').status = status;
    const page = await attempt('driver1', PASSWORD).expect(403);

    expect(page.text.replace(/\s+/g, ' ')).toContain(message);
    expect(db.attempts.at(-1).success).toBe(false);
  });

  test('a disabled account with the wrong password gets only the generic error, and the JSON route blocks it too', async () => {
    user('driver1').status = 'disabled';
    expect((await attempt('driver1', 'nope')).text).not.toContain('disabled');

    const json = await request(app).post('/api/login').send({ username: 'driver1', password: PASSWORD });
    expect(json.status).toBe(403);
    expect(json.body.success).toBe(false);
  });
});

describe('aa-10 back to the page that was asked for', () => {
  test('safeReturnPath keeps paths on this site and refuses everything else', () => {
    expect(safeReturnPath('/admin/create-user?role=driver')).toBe('/admin/create-user?role=driver');
    for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '/login', '/logout', '', undefined, `/${'x'.repeat(600)}`]) {
      expect(safeReturnPath(bad)).toBeNull();
    }
  });

  test('a visitor sent to log in lands on the page they asked for, query intact, once only', async () => {
    const agent = request.agent(app);
    await agent.get('/admin/create-user?role=driver').expect(302).expect('Location', '/login');
    await agent.post('/login').type('form').send({ username: 'admin1', password: 'wrong' }).expect(401);

    await agent.post('/login').type('form').send({ username: 'admin1', password: PASSWORD }).expect('Location', '/admin/create-user?role=driver');
    await agent.post('/logout').type('form').send({});
    const again = request.agent(app);
    await again.post('/login').type('form').send({ username: 'admin1', password: PASSWORD }).expect('Location', '/');
  });
});
