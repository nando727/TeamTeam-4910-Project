// aa-36 a phone number on the profile, optional
// aa-37 the owner is emailed when their name or phone changes
// aa-40, aa-41 the edit form saves or cancels
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');
const { updateUserContact } = require('../src/users/store');
const { sentMessages, clearOutbox } = require('../src/mail/mailer');

const PASSWORD = 'DriverPass1!';
const USER = {
  id: 1, name: 'Dee Driver', email: 'dee@example.com', phone: '864-555-0100', username: 'driver1',
  role: 'driver', status: 'active', sponsor_id: null,
};

let passwordHash;
let account;
let updates;

beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });

beforeEach(() => {
  account = { ...USER };
  updates = [];
  clearOutbox();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
    if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
    if (sql.startsWith('INSERT INTO login_attempts')) return {};
    if (sql.startsWith('SELECT sessions_valid_from')) return [{ revoked: 0 }];
    if (sql.includes('FROM users WHERE username')) return [{ ...account, password_hash: passwordHash }];
    if (sql.includes('FROM users WHERE id')) return [{ ...account }];
    if (sql.startsWith('SELECT id FROM users WHERE email')) return [];
    if (sql.startsWith('UPDATE users SET name')) {
      updates.push(params);
      const [name, email, phone] = params;
      account = { ...account, name, email, phone };
      return { affectedRows: 1 };
    }
    if (sql.includes('FROM email_changes')) return []; // aa-39 no email change waiting
    throw new Error(`Unexpected query: ${sql}`);
  });
});

afterEach(() => { vi.restoreAllMocks(); clearOutbox(); });

async function signedIn() {
  const agent = request.agent(app);
  await agent.post('/login').type('form').send({ username: USER.username, password: PASSWORD }).expect(302);
  const page = await agent.get('/profile/edit').expect(200);
  return { agent, page, token: page.text.match(/name="token" value="([^"]+)"/)[1] };
}

const detailNotices = () => sentMessages().filter(m => /account details were changed/.test(m.subject));

describe('aa-36 phone number', () => {
  test('the profile shows the phone and the edit form fills it in', async () => {
    const { agent, page } = await signedIn();

    expect(page.text).toContain('type="tel"');
    expect(page.text).toContain('value="864-555-0100"');
    expect((await agent.get('/profile').expect(200)).text).toContain('864-555-0100');
  });

  test('a new phone number is saved for the signed-in account', async () => {
    const { agent, token } = await signedIn();
    const saved = await agent.post('/profile').type('form')
      .send({ token, name: USER.name, email: USER.email, phone: ' 864-555-0199 ' }).expect(200);

    expect(updates).toEqual([[USER.name, USER.email, '864-555-0199', 1]]);
    expect(saved.text).toContain('864-555-0199');
  });

  test('a blank phone clears it', async () => {
    const { agent, token } = await signedIn();
    await agent.post('/profile').type('form').send({ token, name: USER.name, email: USER.email, phone: '' }).expect(200);

    expect(updates[0][2]).toBeNull();
  });

  test('a phone longer than 32 characters is refused and nothing is saved', async () => {
    const { agent, token } = await signedIn();
    const page = await agent.post('/profile').type('form')
      .send({ token, name: USER.name, email: USER.email, phone: '1'.repeat(33) }).expect(400);

    expect(page.text).toContain('phone number of up to 32 characters');
    expect(updates).toHaveLength(0);
  });

  test('an edit with no phone field, like a sponsor editing a driver, keeps the stored phone', async () => {
    await updateUserContact(1, { name: 'Dee D. Driver', email: USER.email });

    expect(updates[0][2]).toBe('864-555-0100');
  });
});

describe('aa-37 told when details change', () => {
  test('a new name is emailed to the account, showing old and new', async () => {
    const { agent, token } = await signedIn();
    await agent.post('/profile').type('form')
      .send({ token, name: 'Dee D. Driver', email: USER.email, phone: USER.phone }).expect(200);

    const sent = detailNotices();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(USER.email);
    expect(sent[0].text).toContain('Name was:  Dee Driver');
    expect(sent[0].text).toContain('Name now:  Dee D. Driver');
    expect(sent[0].text).not.toContain('Phone was');
    expect(sent[0].text).toMatch(/tell your sponsor or an administrator/);
  });

  test('a new phone number is announced the same way', async () => {
    await updateUserContact(1, { name: USER.name, email: USER.email, phone: '' });

    const [sent] = detailNotices();
    expect(sent.text).toContain('Phone was:  864-555-0100');
    expect(sent.text).toContain('Phone now:  (none)');
  });

  test('saving with nothing changed sends nothing', async () => {
    await updateUserContact(1, { name: USER.name, email: USER.email, phone: USER.phone });

    expect(detailNotices()).toHaveLength(0);
  });

  test('an email-only change sends only the old-address notice', async () => {
    await updateUserContact(1, { name: USER.name, email: 'dee@elsewhere.example', phone: USER.phone });

    expect(detailNotices()).toHaveLength(0);
    expect(sentMessages().map(m => m.to)).toEqual([USER.email]);
  });

  test('an account with no email has nowhere to send it, the change still saves', async () => {
    account.email = null;
    await updateUserContact(1, { name: 'Dee D. Driver', email: null, phone: USER.phone });

    expect(detailNotices()).toHaveLength(0);
    expect(account.name).toBe('Dee D. Driver');
  });
});

describe('aa-40 save, aa-41 cancel', () => {
  test('the edit form offers Cancel as a plain link back to the profile, not a submit', async () => {
    const { page } = await signedIn();

    expect(page.text).toContain('<a class="button-link" href="/profile">Cancel</a>');
    expect(page.text).toMatch(/<button type="submit">Save<\/button>/);
  });

  test('leaving through Cancel saves nothing, the profile shows the stored details', async () => {
    const { agent } = await signedIn();
    const profile = await agent.get('/profile').expect(200);

    expect(updates).toHaveLength(0);
    expect(profile.text).toContain(USER.name);
    expect(profile.text).toContain(USER.phone);
    expect(detailNotices()).toHaveLength(0);
  });

  test('Save stores the edits and says so', async () => {
    const { agent, token } = await signedIn();
    const page = await agent.post('/profile').type('form')
      .send({ token, name: 'Dee D. Driver', email: USER.email, phone: USER.phone }).expect(200);

    expect(updates).toHaveLength(1);
    expect(page.text).toContain('Profile updated successfully.');
    expect(page.text).toContain('Dee D. Driver');
  });
});
