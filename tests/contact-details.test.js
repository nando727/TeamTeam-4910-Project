// aa-36 name, email and an optional phone on the profile, aa-40 save or aa-41 cancel the edit
// aa-37 the owner is emailed when their details change, the old address when the email does
// aa-38 a new email takes effect only from the link sent to it, aa-39 the profile shows it waiting
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, formToken, USERS, app } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const { updateUserContact } = require('../src/users/store');
const { hashToken } = require('../src/auth/setup-tokens');
const { sentMessages, clearOutbox } = require('../src/mail/mailer');

const OLD = 'dee@example.com';
const NEW = 'dee@newmail.example';
const PHONE = '864-555-0100';

let db;
let changes;   // the email_changes table
let taken;     // addresses other accounts hold
beforeEach(async () => {
  changes = [];
  taken = new Set();
  clearOutbox();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db = await fakeDb({
    users: { ...USERS, driver1: { ...USERS.driver1, phone: PHONE } },
    answers: [
      ['SELECT id FROM users WHERE email', (sql, [email]) => (taken.has(email) ? [{ id: 9 }] : [])],
      ['UPDATE users SET name', (sql, [name, email, phone, id], t) => {
        Object.assign(t.users.find(u => u.id === id), { name, email, phone });
        return { affectedRows: 1 };
      }],
      ['UPDATE users SET email', (sql, [email, id], t) => { t.users.find(u => u.id === id).email = email; return { affectedRows: 1 }; }],
      ['UPDATE email_changes SET used_at = NOW() WHERE user_id', (sql, [userId]) => {
        const waiting = changes.filter(c => c.user_id === userId && !c.used_at);
        waiting.forEach(c => { c.used_at = new Date(); });
        return { affectedRows: waiting.length };
      }],
      ['SELECT new_email', (sql, [userId]) => {
        const row = changes.filter(c => c.user_id === userId && !c.used_at && c.expires_at > new Date()).pop();
        return row ? [{ new_email: row.new_email, expires_ms: row.expires_at.getTime() }] : [];
      }],
      ['INSERT INTO email_changes', (sql, [user_id, new_email, token_hash, expires_at]) => {
        changes.push({ id: changes.length + 1, user_id, new_email, token_hash, expires_at, used_at: null });
        return { insertId: changes.length };
      }],
      ['SELECT id, user_id, new_email', (sql, [tokenHash]) => changes.filter(c => c.token_hash === tokenHash)],
      ['UPDATE email_changes SET used_at = NOW() WHERE id', (sql, [id]) => {
        const row = changes.find(c => c.id === id && !c.used_at);
        if (row) row.used_at = new Date();
        return { affectedRows: row ? 1 : 0 };
      }],
    ],
  });
});
afterEach(() => { vi.restoreAllMocks(); clearOutbox(); });

const account = () => db.users.find(u => u.id === 1);
const detailNotices = () => sentMessages().filter(m => /account details were changed/.test(m.subject));
const emailNotices = () => sentMessages().filter(m => /email address on your account was changed/i.test(m.subject));
async function edit(fields) {
  const agent = await signIn();
  const token = formToken(await agent.get('/profile/edit'));
  return { agent, page: await agent.post('/profile').type('form').send({ token, name: 'Dee Driver', email: OLD, phone: PHONE, ...fields }) };
}
const linkFor = email => sentMessages().find(m => m.to === email)?.text.match(/\/profile\/email\/confirm\/([0-9a-f]{64})/)?.[1];
// opens the link in a fresh browser, like a click from the inbox, and confirms
async function confirm(raw) {
  const browser = request.agent(app);
  const page = await browser.get(`/profile/email/confirm/${raw}`);
  if (page.status !== 200) return page;
  return browser.post(`/profile/email/confirm/${raw}`).type('form').send({ token: formToken(page) });
}

describe('aa-36 the details and aa-40/41 the edit form', () => {
  test('the form fills in the phone, Save stores the edits and says so, Cancel is a plain link back', async () => {
    const agent = await signIn();
    const form = (await agent.get('/profile/edit').expect(200)).text;
    expect(form).toContain('type="tel"');
    expect(form).toContain(`value="${PHONE}"`);
    expect(form).toContain('<a class="button-link" href="/profile">Cancel</a>');

    const { page } = await edit({ name: 'Dee D. Driver', phone: ' 864-555-0199 ' });
    expect(page.text).toContain('Profile updated successfully.');
    expect(account()).toMatchObject({ name: 'Dee D. Driver', phone: '864-555-0199' });
  });

  test('a blank phone clears it, one over 32 characters is refused and nothing is saved', async () => {
    await edit({ phone: '' });
    expect(account().phone).toBeNull();

    const { page } = await edit({ phone: '1'.repeat(33) });
    expect(page.status).toBe(400);
    expect(page.text).toContain('phone number of up to 32 characters');
    expect(account().phone).toBeNull();
  });

  test('an edit with no phone field, like a sponsor editing a driver, keeps the stored phone', async () => {
    await updateUserContact(1, { name: 'Dee D. Driver', email: OLD });
    expect(account().phone).toBe(PHONE);
  });
});

describe('aa-37 the owner is told', () => {
  test('a new name or phone is emailed to the account, old and new, saying who to tell', async () => {
    await edit({ name: 'Dee D. Driver' });
    await updateUserContact(1, { name: 'Dee D. Driver', email: OLD, phone: '' });

    const [name, phone, ...more] = detailNotices();
    expect(more).toEqual([]);
    expect(name.to).toBe(OLD);
    expect(name.text).toContain('Name now:  Dee D. Driver');
    expect(name.text).not.toContain('Phone was');
    expect(name.text).toMatch(/tell your sponsor or an administrator/);
    expect(phone.text).toContain('Phone now:  (none)');
  });

  test('saving with nothing changed, or with no email on file, sends nothing but still saves', async () => {
    await updateUserContact(1, { name: 'Dee Driver', email: OLD, phone: PHONE });
    account().email = null;
    await updateUserContact(1, { name: 'Dee D. Driver', email: null, phone: PHONE });

    expect(sentMessages()).toEqual([]);
    expect(account().name).toBe('Dee D. Driver');
  });

  test('a changed email tells the old address once, showing both, the account and when', async () => {
    await updateUserContact(1, { name: 'Dee Driver', email: NEW });

    const [notice, ...more] = emailNotices();
    expect(more).toEqual([]);
    expect(notice.to).toBe(OLD);
    expect(notice.text).toContain(NEW);
    expect(notice.text).toContain('driver1');
    expect(notice.text).toMatch(/tell an administrator/i);
    expect(notice.text).toMatch(/GMT/);
  });

  test('no notice for a first email, a taken address is refused, and a dead mail server still saves', async () => {
    account().email = null;
    await updateUserContact(1, { name: 'Dee Driver', email: NEW });
    expect(emailNotices()).toEqual([]);

    account().email = OLD;
    taken.add('taken@example.com');
    await expect(updateUserContact(1, { name: 'Dee Driver', email: 'taken@example.com' })).rejects.toThrow(/already exists/i);

    console.log.mockImplementation(() => { throw new Error('mail server unreachable'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await updateUserContact(1, { name: 'Dee Driver', email: 'other@example.com' })).email).toBe('other@example.com');
    expect(await updateUserContact(404, { name: 'X', email: NEW })).toBeNull();
  });
});

describe('aa-38 a new email waits for its own link', () => {
  test('the profile mails a hashed link to the new address and keeps the old one for now', async () => {
    const { page } = await edit({ email: NEW });

    expect(account().email).toBe(OLD);
    expect(page.text).toContain(`We sent a confirmation link to ${NEW}`);
    expect(changes[0].token_hash).toBe(hashToken(linkFor(NEW)));
    expect(emailNotices()).toEqual([]);
  });

  test('just opening the link changes nothing; confirming moves the account and tells the old address', async () => {
    await edit({ email: NEW });
    const raw = linkFor(NEW);
    await request(app).get(`/profile/email/confirm/${raw}`).expect(200);
    expect(account().email).toBe(OLD);

    const page = await confirm(raw);
    expect(page.text).toContain(`Your account now uses <strong>${NEW}</strong>`);
    expect(account().email).toBe(NEW);
    expect(emailNotices()[0].to).toBe(OLD);
  });

  test.each([
    ['works once', async raw => { await confirm(raw); account().email = OLD; }, 410],
    ['expires', async () => { changes[0].expires_at = new Date(Date.now() - 1000); }, 410],
    ['is spent by a second request', async () => { await edit({ email: 'two@newmail.example' }); }, 410],
    ['refuses an address taken while it waited', async () => { taken.add(NEW); }, 409],
  ])('a link %s', async (_, before, status) => {
    await edit({ email: NEW });
    const raw = linkFor(NEW);
    await before(raw);

    expect((await confirm(raw)).status).toBe(status);
    expect(account().email).toBe(OLD);
  });

  test('a taken address is refused before anything is sent, and made-up links are refused', async () => {
    taken.add(NEW);
    expect((await edit({ email: NEW })).page.status).toBe(409);
    expect(sentMessages()).toEqual([]);
    await request(app).get(`/profile/email/confirm/${'a'.repeat(64)}`).expect(410);
    await request(app).get('/profile/email/confirm/not-a-token').expect(410);
  });

  test('the JSON profile endpoint asks the new address too', async () => {
    const res = await (await signIn()).put('/api/profile').send({ name: 'Dee Driver', email: NEW }).expect(200);
    expect(res.body).toMatchObject({ email: OLD, pendingEmail: NEW });
  });
});

describe('aa-39 the profile shows a change waiting', () => {
  test('the new address, when the link expires and that the old one applies, with resend and cancel', async () => {
    const { agent } = await edit({ email: NEW });
    const page = (await agent.get('/profile')).text;

    expect(page).toContain('Waiting for confirmation');
    expect(page).toMatch(/by \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    expect(page).toContain(`your email stays ${OLD}`);
    expect(page).toContain('action="/profile/email/resend"');
    expect(page).toContain('action="/profile/email/cancel"');
  });

  test('nothing waiting or an expired change shows nothing', async () => {
    const { agent } = await edit({ email: NEW });
    changes[0].expires_at = new Date(Date.now() - 1000);
    expect((await agent.get('/profile')).text).not.toContain('Waiting for confirmation');
  });

  test('resend mails a new link and kills the old one; cancel kills it and keeps the old address', async () => {
    const { agent } = await edit({ email: NEW });
    const first = linkFor(NEW);
    clearOutbox();
    const resent = await agent.post('/profile/email/resend').type('form').send({ token: formToken(await agent.get('/profile')) }).expect(200);
    expect(resent.text).toContain(`We sent a new confirmation link to ${NEW}`);
    expect((await confirm(first)).status).toBe(410);

    const second = linkFor(NEW);
    const cancelled = await agent.post('/profile/email/cancel').type('form').send({ token: formToken(await agent.get('/profile')) }).expect(200);
    expect(cancelled.text).toContain(`The email change was cancelled. Your email stays ${OLD}.`);
    expect((await confirm(second)).status).toBe(410);
  });

  test('resend or cancel with nothing waiting says so, and signed out they go to log in', async () => {
    const agent = await signIn();
    const token = formToken(await agent.get('/profile'));
    expect((await agent.post('/profile/email/resend').type('form').send({ token }).expect(409)).text).toContain('There is no email change waiting');
    await agent.post('/profile/email/cancel').type('form').send({ token }).expect(409);
    await request(app).post('/profile/email/resend').expect(302).expect('Location', '/login');
  });
});
