// aa-38 a new email takes effect only from the link sent to that address
// aa-39 and the profile shows the change while it waits
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');
const { hashToken } = require('../src/auth/setup-tokens');
const { sentMessages, clearOutbox } = require('../src/mail/mailer');

const PASSWORD = 'DriverPass1!';
const OLD = 'dee@example.com';
const NEW = 'dee@newmail.example';
const USER = { id: 1, name: 'Dee Driver', email: OLD, phone: null, username: 'driver1', role: 'driver', status: 'active', sponsor_id: null };

let passwordHash;
let account;
let changes;   // the email_changes table
let taken;     // addresses other accounts hold

beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });

beforeEach(() => {
  account = { ...USER };
  changes = [];
  taken = new Set();
  clearOutbox();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
    if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
    if (sql.startsWith('INSERT INTO login_attempts')) return {};
    if (sql.startsWith('SELECT sessions_valid_from')) return [{ revoked: 0 }];
    if (sql.includes('FROM users WHERE username')) return [{ ...account, password_hash: passwordHash }];
    if (sql.includes('FROM users WHERE id')) return [{ ...account }];
    if (sql.startsWith('SELECT id FROM users WHERE email')) return taken.has(params[0]) ? [{ id: 9 }] : [];
    if (sql.startsWith('UPDATE users SET name')) {
      const [name, email, phone] = params;
      account = { ...account, name, email, phone };
      return { affectedRows: 1 };
    }
    if (sql.startsWith('UPDATE users SET email')) { account.email = params[0]; return { affectedRows: 1 }; }
    if (sql.startsWith('UPDATE email_changes SET used_at = NOW() WHERE user_id')) {
      const waiting = changes.filter(c => c.user_id === params[0] && !c.used_at);
      waiting.forEach(c => { c.used_at = new Date(); });
      return { affectedRows: waiting.length };
    }
    if (sql.startsWith('SELECT new_email')) {
      const row = changes.filter(c => c.user_id === params[0] && !c.used_at && c.expires_at > new Date()).pop();
      return row ? [{ new_email: row.new_email, expires_ms: row.expires_at.getTime() }] : [];
    }
    if (sql.startsWith('INSERT INTO email_changes')) {
      const [user_id, new_email, token_hash, expires_at] = params;
      changes.push({ id: changes.length + 1, user_id, new_email, token_hash, expires_at, used_at: null });
      return { insertId: changes.length };
    }
    if (sql.startsWith('SELECT id, user_id, new_email')) return changes.filter(c => c.token_hash === params[0]);
    if (sql.startsWith('UPDATE email_changes SET used_at = NOW() WHERE id')) {
      const row = changes.find(c => c.id === params[0] && !c.used_at);
      if (row) row.used_at = new Date();
      return { affectedRows: row ? 1 : 0 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
});

afterEach(() => { vi.restoreAllMocks(); clearOutbox(); });

async function signedIn() {
  const agent = request.agent(app);
  await agent.post('/login').type('form').send({ username: USER.username, password: PASSWORD }).expect(302);
  const page = await agent.get('/profile/edit').expect(200);
  return { agent, token: page.text.match(/name="token" value="([^"]+)"/)[1] };
}

async function askFor(email = NEW) {
  const { agent, token } = await signedIn();
  const page = await agent.post('/profile').type('form').send({ token, name: USER.name, email }).expect(200);
  const mail = sentMessages().find(m => m.to === email);
  return { page, mail, link: mail && mail.text.match(/\/profile\/email\/confirm\/([0-9a-f]{64})/) };
}

// opens the link in a fresh browser, like a click from the inbox, and confirms
async function confirm(raw) {
  const browser = request.agent(app);
  const page = await browser.get(`/profile/email/confirm/${raw}`);
  if (page.status !== 200) return page;
  const token = page.text.match(/name="token" value="([^"]+)"/)[1];
  return browser.post(`/profile/email/confirm/${raw}`).type('form').send({ token });
}

describe('asking for a new email', () => {
  test('sends a link to the new address and keeps the old one for now', async () => {
    const { page, mail, link } = await askFor();

    expect(account.email).toBe(OLD);
    expect(mail.subject).toMatch(/confirm your new email/i);
    expect(link).not.toBeNull();
    expect(changes[0].token_hash).toBe(hashToken(link[1]));
    expect(changes[0].token_hash).not.toBe(link[1]);
    expect(page.text).toContain(`We sent a confirmation link to ${NEW}`);
  });

  test('an address another account uses is refused before anything is sent', async () => {
    taken.add(NEW);
    const { agent, token } = await signedIn();
    await agent.post('/profile').type('form').send({ token, name: USER.name, email: NEW }).expect(409);

    expect(changes).toHaveLength(0);
    expect(sentMessages()).toHaveLength(0);
  });

  test('a second request spends the first link', async () => {
    const first = await askFor('one@newmail.example');
    await askFor(NEW);

    expect((await confirm(first.link[1])).status).toBe(410);
    expect(account.email).toBe(OLD);
  });
});

describe('opening the link', () => {
  test('just opening it changes nothing, a mail scanner can follow it safely', async () => {
    const { link } = await askFor();
    const page = await request(app).get(`/profile/email/confirm/${link[1]}`).expect(200);

    expect(page.text).toContain(NEW);
    expect(account.email).toBe(OLD);
  });

  test('confirming moves the account to the new address and tells the old one', async () => {
    const { link } = await askFor();
    clearOutbox();
    const page = await confirm(link[1]);

    expect(page.status).toBe(200);
    expect(page.text).toContain(`Your account now uses <strong>${NEW}</strong>`);
    expect(account.email).toBe(NEW);
    const notice = sentMessages().find(m => /email address on your account was changed/.test(m.subject));
    expect(notice.to).toBe(OLD);
  });

  test('a link works once', async () => {
    const { link } = await askFor();
    await confirm(link[1]);
    account.email = OLD;

    expect((await confirm(link[1])).status).toBe(410);
    expect(account.email).toBe(OLD);
  });

  test('an expired link is refused', async () => {
    const { link } = await askFor();
    changes[0].expires_at = new Date(Date.now() - 1000);

    expect((await confirm(link[1])).status).toBe(410);
    expect(account.email).toBe(OLD);
  });

  test('a made-up link is refused', async () => {
    await request(app).get(`/profile/email/confirm/${'a'.repeat(64)}`).expect(410);
    await request(app).get('/profile/email/confirm/not-a-token').expect(410);
  });

  test('an address taken while the link waited is not used', async () => {
    const { link } = await askFor();
    taken.add(NEW);
    const page = await confirm(link[1]);

    expect(page.status).toBe(409);
    expect(page.text).toContain('already in use');
    expect(account.email).toBe(OLD);
  });
});

describe('the JSON profile endpoint', () => {
  test('asks the new address too, instead of changing it', async () => {
    const { agent } = await signedIn();
    const res = await agent.put('/api/profile').send({ name: USER.name, email: NEW }).expect(200);

    expect(res.body.email).toBe(OLD);
    expect(res.body.pendingEmail).toBe(NEW);
    expect(account.email).toBe(OLD);
    expect(sentMessages().map(m => m.to)).toEqual([NEW]);
  });
});

// aa-39 the profile shows a waiting change, and can resend or cancel it
describe('a change waiting for confirmation', () => {
  const profileToken = page => page.text.match(/name="token" value="([^"]+)"/)[1];

  test('the profile shows the new address, when the link expires, and that the old one still applies', async () => {
    const { agent, token } = await signedIn();
    await agent.post('/profile').type('form').send({ token, name: USER.name, email: NEW }).expect(200);
    const page = await agent.get('/profile').expect(200);

    expect(page.text).toContain('Waiting for confirmation');
    expect(page.text).toContain(NEW);
    expect(page.text).toMatch(/by \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    expect(page.text).toContain(`your email stays ${OLD}`);
    expect(page.text).toContain('action="/profile/email/resend"');
    expect(page.text).toContain('action="/profile/email/cancel"');
  });

  test('nothing waiting, nothing shown', async () => {
    const { agent } = await signedIn();
    const page = await agent.get('/profile').expect(200);

    expect(page.text).not.toContain('Waiting for confirmation');
  });

  test('an expired change is no longer shown', async () => {
    const { agent, token } = await signedIn();
    await agent.post('/profile').type('form').send({ token, name: USER.name, email: NEW }).expect(200);
    changes[0].expires_at = new Date(Date.now() - 1000);

    expect((await agent.get('/profile').expect(200)).text).not.toContain('Waiting for confirmation');
  });

  test('resend mails a new link and the old one stops working', async () => {
    const { agent, token } = await signedIn();
    await agent.post('/profile').type('form').send({ token, name: USER.name, email: NEW }).expect(200);
    const firstLink = sentMessages()[0].text.match(/confirm\/([0-9a-f]{64})/)[1];
    clearOutbox();

    const page = await agent.post('/profile/email/resend').type('form').send({ token: profileToken(await agent.get('/profile')) }).expect(200);

    expect(page.text).toContain(`We sent a new confirmation link to ${NEW}`);
    expect(sentMessages().map(m => m.to)).toEqual([NEW]);
    expect((await confirm(firstLink)).status).toBe(410);
    const secondLink = sentMessages().find(m => m.to === NEW).text.match(/confirm\/([0-9a-f]{64})/)[1];
    expect((await confirm(secondLink)).status).toBe(200);
    expect(account.email).toBe(NEW);
  });

  test('cancel spends the link and keeps the old address', async () => {
    const { agent, token } = await signedIn();
    await agent.post('/profile').type('form').send({ token, name: USER.name, email: NEW }).expect(200);
    const link = sentMessages()[0].text.match(/confirm\/([0-9a-f]{64})/)[1];

    const page = await agent.post('/profile/email/cancel').type('form').send({ token: profileToken(await agent.get('/profile')) }).expect(200);

    expect(page.text).toContain(`The email change was cancelled. Your email stays ${OLD}.`);
    expect(page.text).not.toContain('Waiting for confirmation');
    expect((await confirm(link)).status).toBe(410);
    expect(account.email).toBe(OLD);
  });

  test('resend or cancel with nothing waiting says so and sends nothing', async () => {
    const { agent } = await signedIn();
    const token = profileToken(await agent.get('/profile'));

    expect((await agent.post('/profile/email/resend').type('form').send({ token }).expect(409)).text)
      .toContain('There is no email change waiting to be confirmed.');
    await agent.post('/profile/email/cancel').type('form').send({ token }).expect(409);
    expect(sentMessages()).toHaveLength(0);
  });

  test('signed out, resend and cancel go to the login page', async () => {
    await request(app).post('/profile/email/resend').expect(302).expect('Location', '/login');
    await request(app).post('/profile/email/cancel').expect(302).expect('Location', '/login');
  });
});
