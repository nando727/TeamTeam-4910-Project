// aa-48 a new account chooses its own password through a one-time setup link, aa-49 for a set window
// aa-50 the admin can send a fresh link, aa-23 any password change spends a waiting one
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, formToken, PASSWORD, app } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const { issueSetupToken, hashToken, linkLifetimeHours } = require('../src/auth/setup-tokens');
const { updateUserPassword } = require('../src/users/store');
const { sentMessages, clearOutbox } = require('../src/mail/mailer');

const NEW = 'BrandNew2@';
const SPONSORS = [{ id: 7, name: 'Northstar Freight', contactEmail: 'ops@northstar.test', status: 'active' }];

let db;
beforeEach(async () => {
  clearOutbox();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db = await fakeDb({
    answers: [
      ['INSERT INTO users', (sql, [name, email, username, password_hash, role], t) => {
        t.users.push({ id: 9, name, email, username, password_hash, role, status: 'active', sponsor_id: null, sessionsValidFrom: 0 });
        return { insertId: 9 };
      }],
      ['SELECT COUNT(*) AS count FROM login_attempts', () => [{ count: 0 }]],
      ['SELECT COUNT(*) AS total FROM users u', (sql, p, t) => [{ total: t.users.length }]],
      ['SELECT u.id, u.name, u.email, u.username, u.role, u.status', (sql, p, t) => t.users],
      ['SELECT id, name, contact_email AS contactEmail', () => SPONSORS],
      ['FROM users ORDER BY', (sql, p, t) => t.users],
    ],
  });
});
afterEach(() => { vi.restoreAllMocks(); clearOutbox(); delete process.env.SETUP_LINK_HOURS; });

const linkIn = text => text.match(/\/setup\/([0-9a-f]{64})/)[1];
const open = raw => request.agent(app).get(`/setup/${raw}`);
async function claim(raw, password = NEW, confirm = password) {
  const browser = request.agent(app);
  const form = await browser.get(`/setup/${raw}`);
  if (form.status !== 200) return form;
  return browser.post(`/setup/${raw}`).type('form').send({ token: formToken(form), password, confirmPassword: confirm });
}
async function createWithoutPassword() {
  const admin = await signIn('admin1');
  const page = await admin.post('/admin/create-user').type('form').send({
    token: formToken(await admin.get('/admin/create-user')), name: 'Nia New', email: 'nia@example.com', username: 'nia', role: 'driver', password: '',
  });
  return { admin, page };
}

describe('the token', () => {
  test('is long, random and stored only as its hash, for SETUP_LINK_HOURS (48 by default)', async () => {
    const a = await issueSetupToken(1);
    const b = await issueSetupToken(1);

    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(db.setups[0].token_hash).toBe(hashToken(a));
    expect(JSON.stringify(db.setups)).not.toContain(a);
    expect(linkLifetimeHours()).toBe(48);
    process.env.SETUP_LINK_HOURS = '2';
    expect(linkLifetimeHours()).toBe(2);
  });
});

describe('creating an account without a password', () => {
  test('shows the admin the link, emails the same link, and leaves a password nobody knows', async () => {
    const { page } = await createWithoutPassword();
    const raw = linkIn(page.text);

    expect(page.text).toContain('User created successfully.');
    expect(sentMessages().find(m => m.to === 'nia@example.com').text).toContain(`/setup/${raw}`);
    expect(db.setups[0].token_hash).toBe(hashToken(raw));
    await request(app).post('/login').type('form').send({ username: 'nia', password: '' }).expect(400);
  });

  test('with a password it works as before and issues no link, and the rules still apply', async () => {
    const admin = await signIn('admin1');
    const create = async fields => admin.post('/admin/create-user').type('form').send({
      token: formToken(await admin.get('/admin/create-user')), name: 'Nia New', email: 'nia@example.com', username: 'nia', role: 'driver', ...fields,
    });

    expect((await create({ password: 'short' })).text).toContain('at least 8 characters');
    expect((await create({ password: '', email: 'not-an-email' })).text).toContain('valid email address');
    expect((await create({ password: NEW })).text).not.toContain('/setup/');
    expect(db.setups).toEqual([]);
  });
});

describe('using the link', () => {
  test('needs no login, sets a hashed password, sends the user to log in, and works only once', async () => {
    const raw = await issueSetupToken(1);
    expect((await open(raw)).text).toContain('Set your password');

    const res = await claim(raw);

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login?setup=1');
    expect((await request(app).get('/login?setup=1')).text).toContain('Your password is set. Please log in.');
    expect(db.users[0].password_hash).toMatch(/^\$2[aby]\$/);
    expect(db.audit[0]).toMatchObject({ type: 'password.changed', detail: 'method=setup-link' });
    await open(raw).expect(410);
  });

  test.each([
    ['unknown', () => 'a'.repeat(64)],
    ['expired', async () => { const raw = await issueSetupToken(1); db.setups[0].expires_at = new Date(Date.now() - 1000); return raw; }],
  ])('an %s link is refused', async (_, make) => {
    await open(await make()).expect(410);
  });

  test('a weak or mismatched password is refused without spending the link', async () => {
    const raw = await issueSetupToken(1);

    expect((await claim(raw, 'short')).text).toContain('at least 8 characters');
    expect((await claim(raw, NEW, 'Different3#')).text).toContain('must match');
    expect(db.setups[0].used).toBe(false);
  });

  test('a link that expires while its form is open cannot be used, and a submit needs the form token', async () => {
    const raw = await issueSetupToken(1);
    const browser = request.agent(app);
    const form = await browser.get(`/setup/${raw}`);
    await browser.post(`/setup/${raw}`).type('form').send({ password: NEW, confirmPassword: NEW }).expect(403);

    db.setups[0].expires_at = new Date(Date.now() - 1000);
    await browser.post(`/setup/${raw}`).type('form').send({ token: formToken(form), password: NEW, confirmPassword: NEW }).expect(410);
  });
});

describe('aa-23 a waiting link is spent by any password change', () => {
  test.each(['admin-reset', 'profile', 'reset-link'])('by %s, marked used and never deleted, before the new password is stored', async (method) => {
    const raw = await issueSetupToken(1);
    await updateUserPassword(1, NEW, { method });

    expect(db.setups).toHaveLength(1);
    expect(db.setups[0].used).toBe(true);
    const order = db.queries.map(([sql]) => sql);
    expect(order.findIndex(s => s.startsWith('UPDATE setup_tokens'))).toBeLessThan(order.findIndex(s => s.startsWith('UPDATE users SET password_hash')));
    await open(raw).expect(410);
  });

  test('claiming one link spends any other link for the same account', async () => {
    const first = await issueSetupToken(1);
    const second = await issueSetupToken(1);
    await claim(second);

    await open(first).expect(410);
  });
});

describe('sending a new link', () => {
  const resend = async (agent, id, token) =>
    agent.post(`/admin/manage-users/${id}/setup-link`).type('form').send({ token: token ?? formToken(await agent.get('/admin/manage-users')) });

  test('is offered only for an account that never used its link', async () => {
    await issueSetupToken(1);
    const page = await (await signIn('admin1')).get('/admin/manage-users');

    expect(page.text).toContain('/admin/manage-users/1/setup-link');
    expect(page.text).not.toContain('/admin/manage-users/2/setup-link');
  });

  test('gives the admin a new link, mails it, kills the old one, and the new one opens the form', async () => {
    const old = await issueSetupToken(1);
    const admin = await signIn('admin1');
    expect((await resend(admin, 1)).status).toBe(303);
    const page = await admin.get('/admin/manage-users');

    expect(page.text).toMatch(/New setup link for driver1/);
    const raw = linkIn(page.text);
    expect(sentMessages().at(-1).text).toContain(`/setup/${raw}`);
    await open(old).expect(410);
    await open(raw).expect(200);
  });

  test('is refused for an account that already set a password, without the form token, and for a driver', async () => {
    const admin = await signIn('admin1');
    expect((await resend(admin, 2)).status).toBe(303);
    expect((await admin.get('/admin/manage-users')).text).toContain('sponsor1 has already set a password');

    await issueSetupToken(1);
    expect((await resend(admin, 1, 'made-up')).status).toBe(403);
    expect((await resend(await signIn('driver1'), 1, 'x')).status).toBe(403);
    expect(db.setups).toHaveLength(1);
  });
});
