// aa-29 a new password must be new, aa-79 and not one of the account's last five
// the rule lives in the store, so every route that sets a password gets it
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, formToken, PASSWORD, app } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const { updateUserPassword, createUser, SamePasswordError } = require('../src/users/store');
const { hashPassword } = require('../src/auth/password');
const { PASSWORD_HISTORY_LIMIT } = require('../src/auth/password-policy');
const { sentMessages, clearOutbox } = require('../src/mail/mailer');

let db;
beforeEach(async () => {
  clearOutbox();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db = await fakeDb({
    answers: [
      ['SELECT COUNT(*) AS count FROM login_attempts', () => [{ count: 0 }]],
      ['INSERT INTO users', (sql, [name, email, username, password_hash, role], t) => {
        t.users.push({ id: 9, name, email, username, password_hash, role, status: 'active', sessionsValidFrom: 0 });
        return { insertId: 9 };
      }],
    ],
  });
});
afterEach(() => { vi.restoreAllMocks(); clearOutbox(); });

const driver = () => db.users.find(u => u.username === 'driver1');
const OLD = 'OldPass9$';
const remember = async (...passwords) => {
  for (const p of passwords) db.history.push({ id: db.history.length + 1, user_id: 1, password_hash: await hashPassword(p) });
};
async function resetLink() {
  await request(app).post('/forgot-password').type('form').send({ username: 'driver1' });
  return sentMessages().at(-1).text.match(/\/reset-password\/([0-9a-f]{64})/)[1];
}
const useLink = (raw, password) => request(app).post(`/reset-password/${raw}`).type('form').send({ newPassword: password, confirmPassword: password });
async function adminSets(password) {
  const admin = await signIn('admin1');
  const token = formToken(await admin.get('/admin/manage-users/1/password'));
  return admin.post('/admin/manage-users/1/password').type('form').send({ token, newPassword: password, confirmPassword: password });
}

describe('the current password and recent ones are refused', () => {
  test('on the emailed link, without spending it, so a real new password still works', async () => {
    await remember(OLD);
    const raw = await resetLink();

    for (const reused of [PASSWORD, OLD]) {
      const page = await useLink(raw, reused).expect(400);
      expect(page.text).toContain('used that password before');
    }
    expect(driver().password_hash).toBe(db.users.find(u => u.id === 1).password_hash);
    await useLink(raw, 'Fresh4%pass').expect(303);
  });

  test('on an admin reset, naming the account holder', async () => {
    await remember(OLD);
    const page = await adminSets(OLD);

    expect(page.status).toBe(400);
    expect(page.text).toContain('driver1 has used that password before');
  });

  test('on the profile, where the current one gets its own message', async () => {
    await remember(OLD);
    const agent = await signIn();
    const change = async password => agent.post('/profile/password').type('form').send({
      token: formToken(await agent.get('/profile/password')), currentPassword: PASSWORD, newPassword: password, confirmPassword: password,
    });

    expect((await change(PASSWORD)).text).toContain('different from your current one');
    expect((await change(OLD)).text).toContain('used that password before');
  });

  test('by the store itself, leaving the account, its links and its history exactly as they were', async () => {
    await remember(OLD);
    const before = JSON.stringify({ hash: driver().password_hash, history: db.history });

    await expect(updateUserPassword(1, OLD, { method: 'reset-link' })).rejects.toBeInstanceOf(SamePasswordError);

    expect(JSON.stringify({ hash: driver().password_hash, history: db.history })).toBe(before);
    expect(db.audit).toEqual([]);
  });
});

describe('what the rule does not reach', () => {
  test(`a password older than the last ${PASSWORD_HISTORY_LIMIT} can be used again`, async () => {
    await remember(OLD, 'Two2@pass', 'Three3#pa', 'Four4$pas', 'Five5%pas', 'Six6^pass');
    expect(await updateUserPassword(1, OLD, { method: 'profile' })).toBe(true);
  });

  test("another account's old password is none of this account's business", async () => {
    db.history.push({ id: 1, user_id: 2, password_hash: await hashPassword(OLD) });
    expect(await updateUserPassword(1, OLD, { method: 'profile' })).toBe(true);
  });

  test('an unclaimed account matches nothing, so a setup link is never refused', async () => {
    driver().password_hash = '!no-password-set';
    expect(await updateUserPassword(1, PASSWORD, { method: 'setup-link' })).toBe(true);
  });
});

describe('aa-79 the history', () => {
  test('a password that is set is remembered by its stored hash, never the password', async () => {
    await updateUserPassword(1, OLD, { method: 'profile' });

    expect(db.history).toEqual([{ id: 1, user_id: 1, password_hash: driver().password_hash }]);
    expect(JSON.stringify(db.history)).not.toContain(OLD);
  });

  test('an account created with a password remembers it, so it cannot come back later', async () => {
    const { id } = await createUser({ name: 'New', email: 'n@x.example', username: 'newbie', password: OLD, role: 'driver' });
    await updateUserPassword(id, 'Moved7&on', { method: 'profile' });

    await expect(updateUserPassword(id, OLD, { method: 'profile' })).rejects.toBeInstanceOf(SamePasswordError);
  });

  test(`keeps the newest ${PASSWORD_HISTORY_LIMIT} per account, pruning only that account`, async () => {
    db.history.push({ id: 100, user_id: 2, password_hash: 'theirs' });
    for (const p of ['A1!aaaaa', 'B2@bbbbb', 'C3#ccccc', 'D4$ddddd', 'E5%eeeee', 'F6^fffff']) {
      await updateUserPassword(1, p, { method: 'profile' });
    }

    expect(db.history.filter(r => r.user_id === 1)).toHaveLength(PASSWORD_HISTORY_LIMIT);
    expect(db.history.some(r => r.user_id === 2)).toBe(true);
  });

  test('the migration matches the schema, can be rerun, and skips accounts with no password yet', () => {
    const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
    const table = text => text.match(/CREATE TABLE IF NOT EXISTS password_history \([\s\S]*?\n\);/)[0];
    const migration = read('../db/migrations/021_password_history.sql');

    expect(table(read('../db/schema.sql'))).toBe(table(migration));
    expect(migration).toMatch(/NOT EXISTS \(SELECT 1 FROM password_history h WHERE h\.user_id = u\.id\)/);
    expect(migration).toContain("u.password_hash LIKE '$2%'");
  });
});
