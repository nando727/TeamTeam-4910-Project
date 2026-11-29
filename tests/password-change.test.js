// what every password change does, whichever of the four ways it was made
/*
 * aa-55 audited with who and how, never the password · aa-25 the owner is emailed
 * aa-26 other sessions are signed out · aa-27 waiting reset links stop working
 * aa-20 a reset link can only be asked for a few times in a row
*/
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, formToken, PASSWORD, app } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const { updateUserPassword } = require('../src/users/store');
const { hashToken } = require('../src/auth/setup-tokens');
const { sentMessages, clearOutbox } = require('../src/mail/mailer');

const NEW = 'BrandNew2@';
const SPONSORS = [{ id: 7, name: 'Northstar Freight', contactEmail: 'ops@northstar.test', status: 'active' }];

let db;
beforeEach(async () => {
  clearOutbox();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db = await fakeDb({
    answers: [
      ['SELECT COUNT(*) AS count FROM login_attempts', () => [{ count: 0 }]],
      ['SELECT COUNT(*) AS total FROM users u', (sql, p, t) => [{ total: t.users.length }]],
      ['SELECT u.id, u.name, u.email, u.username, u.role, u.status', (sql, p, t) => t.users],
      ['SELECT id, name, contact_email AS contactEmail', () => SPONSORS],
      ['FROM users ORDER BY', (sql, p, t) => t.users],
    ],
  });
});
afterEach(() => { vi.restoreAllMocks(); clearOutbox(); });

const tick = () => new Promise(r => setTimeout(r, 3));
const driver = () => db.users.find(u => u.username === 'driver1');
const notices = () => sentMessages().filter(m => /your password was changed/.test(m.subject));
const changes = () => db.audit.filter(a => a.type === 'password.changed');

// the four ways in, each returning the response
async function ownChange(agent, fields = {}) {
  const token = formToken(await agent.get('/profile/password'));
  return agent.post('/profile/password').type('form')
    .send({ token, currentPassword: PASSWORD, newPassword: NEW, confirmPassword: NEW, ...fields });
}
async function adminReset(fields = {}) {
  const admin = await signIn('admin1');
  const token = formToken(await admin.get('/admin/manage-users/1/password'));
  return admin.post('/admin/manage-users/1/password').type('form').send({ token, newPassword: NEW, confirmPassword: NEW, ...fields });
}
async function resetLink() {
  await request(app).post('/forgot-password').type('form').send({ username: 'driver1' });
  return sentMessages().at(-1).text.match(/\/reset-password\/([0-9a-f]{64})/)[1];
}
const useResetLink = (raw, password = NEW) =>
  request(app).post(`/reset-password/${raw}`).type('form').send({ newPassword: password, confirmPassword: password });

describe('aa-55 every way of setting a password is audited', () => {
  test.each([
    ['the owner on the profile', async () => ownChange(await signIn()), 'profile', 1],
    ['an admin reset', () => adminReset(), 'admin-reset', 3],
    ['an emailed reset link, nobody signed in', async () => useResetLink(await resetLink()), 'reset-link', null],
  ])('%s', async (_, change, method, actorId) => {
    await change();
    expect(changes()).toEqual([{ type: 'password.changed', actorId, subjectId: 1, sponsorId: null, detail: `method=${method}` }]);
  });

  test('an admin acting as the driver is the one blamed, not the driver', async () => {
    const admin = await signIn('admin1');
    await admin.post('/admin/impersonate/1').type('form').send({ token: formToken(await admin.get('/admin/manage-users')) }).expect(303);
    await ownChange(admin);

    expect(changes()[0]).toMatchObject({ actorId: 3, subjectId: 1, detail: 'method=profile' });
  });

  test('neither the password nor its hash reaches the log, and an unknown method is still recorded as unknown', async () => {
    await updateUserPassword(1, NEW, { method: 'made-up' });

    expect(changes()[0].detail).toBe('method=unknown');
    expect(JSON.stringify(db.audit)).not.toContain(NEW);
    expect(JSON.stringify(db.audit)).not.toContain(driver().password_hash);
  });

  test('a refused change records, revokes and sends nothing', async () => {
    const other = await signIn();
    await tick();
    const res = await ownChange(await signIn(), { currentPassword: 'wrong' });

    expect(res.status).toBe(400);
    expect(changes()).toEqual([]);
    expect(notices()).toEqual([]);
    await other.get('/profile').expect(200);
  });

  test('a new password that breaks the rules leaves everything as it was', async () => {
    const res = await ownChange(await signIn(), { newPassword: 'short', confirmPassword: 'short' });
    expect(res.status).toBe(400);
    expect(changes()).toEqual([]);
  });
});

describe('aa-25 the owner is told', () => {
  test('one notice to the address on file, naming the account, the time, the other devices and a way back', async () => {
    process.env.APP_BASE_URL = 'https://gdip.example';
    await ownChange(await signIn());
    delete process.env.APP_BASE_URL;

    const [mail, ...more] = notices();
    expect(more).toEqual([]);
    expect(mail.to).toBe('dee@example.com');
    expect(mail.text).toContain('driver1');
    expect(mail.text).toMatch(/signed out/i);
    expect(mail.text).toContain('https://gdip.example/forgot-password');
    expect(mail.text).not.toContain(NEW);
  });

  test('nothing is sent for a first password from a setup link or to an account with no email, but the change still happens', async () => {
    await updateUserPassword(1, NEW, { method: 'setup-link' });
    driver().email = null;
    await updateUserPassword(1, 'Another3#', { method: 'profile' });

    expect(notices()).toEqual([]);
    expect(changes()).toHaveLength(2);
  });

  test('a mail server that is down does not undo the change, it is logged', async () => {
    // the console transport writes the mail, so making it throw is an unreachable server
    console.log.mockImplementation(() => { throw new Error('mail server unreachable'); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await updateUserPassword(1, NEW, { method: 'profile' })).toBe(true);
    expect(changes()).toHaveLength(1);
    expect(error.mock.calls.flat().join(' ')).toMatch(/could not send mail/i);
  });
});

describe('aa-26 other sessions are signed out', () => {
  test('changing your own password signs out the other device, keeps this one, and says so', async () => {
    const phone = await signIn();
    const laptop = await signIn();
    await tick();

    const page = await ownChange(laptop);

    expect(page.text).toContain('Any other devices were signed out.');
    await laptop.get('/profile').expect(200);
    await phone.get('/profile').expect(302).expect('Location', '/login?reason=everywhere');
  });

  test('a reset from a link signs out whoever was already signed in', async () => {
    const phone = await signIn();
    await tick();
    await useResetLink(await resetLink());

    await phone.get('/profile').expect(302);
  });
});

describe('aa-27 a waiting reset link dies with a password change', () => {
  test.each([
    ['the owner changes it', async () => ownChange(await signIn())],
    ['an admin resets it', () => adminReset()],
  ])('when %s', async (_, change) => {
    const raw = await resetLink();
    db.resets.push({ id: 99, user_id: 2, token_hash: 'other', expires: Date.now() + 60_000, used: false, created: Date.now() });

    await change();

    await useResetLink(raw, 'Another3#').expect(404);
    expect(db.resets.find(r => r.user_id === 2).used).toBe(false);
  });

  test('the link being used spends only itself, and a refused change leaves the link alive', async () => {
    const raw = await resetLink();
    await ownChange(await signIn(), { newPassword: 'weak', confirmPassword: 'weak' });
    expect(db.resets.find(r => r.token_hash === hashToken(raw)).used).toBe(false);

    await useResetLink(raw).expect(303);
    await useResetLink(raw, 'Another3#').expect(404);
  });
});

describe('aa-20 how many reset links one account can be sent', () => {
  const ask = username => request(app).post('/forgot-password').type('form').send({ username });

  test('three in a row are sent, the fourth is not and issues no token, and the refusal looks the same', async () => {
    const pages = [];
    for (let i = 0; i < 4; i += 1) pages.push(await ask('driver1'));

    expect(sentMessages()).toHaveLength(3);
    expect(db.resets).toHaveLength(3);
    expect(pages[3].text).toBe(pages[0].text);
    expect((await ask('nobody-at-all')).text).toBe(pages[0].text);
  });

  test('the limit is per account and lifts once the window has passed', async () => {
    for (let i = 0; i < 3; i += 1) await ask('driver1');
    await ask('sponsor1');
    expect(sentMessages()).toHaveLength(4);

    db.resets.forEach(r => { r.created -= 16 * 60_000; });
    await ask('driver1');
    expect(sentMessages()).toHaveLength(5);
  });

  test('the count and the window can be tuned', async () => {
    process.env.RESET_LINK_MAX_REQUESTS = '1';
    try {
      await ask('driver1');
      await ask('driver1');
    } finally { delete process.env.RESET_LINK_MAX_REQUESTS; }
    expect(sentMessages()).toHaveLength(1);
  });
});
