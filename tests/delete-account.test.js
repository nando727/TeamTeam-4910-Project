// usability an admin deletes an account: closed for good, its history kept
// a sponsor deletes its own sponsor users the same way, never a driver other sponsors share
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, attempt, formToken, PASSWORD, USERS, app } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { NO_PASSWORD } = require('../src/auth/password');

let t;          // the fake tables
let executed;   // statements run inside the delete's transaction
let activeAdmins;

beforeEach(async () => {
  executed = [];
  activeAdmins = 2;
  t = await fakeDb({
    // sponsor1 and sam work for organization 7, driver1 is one of its drivers
    users: { ...USERS, sam: { id: 5, name: 'Sam', email: 'sam@x.example', username: 'sam', role: 'sponsor', status: 'active', sponsor_id: 7, phone: null } },
    answers: [
      ['WHERE u.id = ? AND (', (sql, [id, sponsorId], tables) => tables.users.filter(u => u.id === id && u.status !== 'deleted'
        && ((u.role === 'sponsor' && u.sponsor_id === sponsorId) || (u.role === 'driver' && sponsorId === 7)))],
      ["FROM users WHERE role = 'admin' AND status = 'active'", () => [{ total: activeAdmins }]],
      ['COALESCE(SUM(point_balance), 0) AS points FROM driver_sponsors', () => [{ total: 2, points: 150 }]],
      ["FROM sponsor_applications WHERE driver_id = ? AND status = 'pending'", () => [{ total: 1 }]],
      ['SELECT COUNT(*) AS total FROM users u', (sql, p, tables) => [{ total: tables.users.length }]],
      ['SELECT u.id, u.name, u.email, u.username, u.role, u.status', (sql, p, tables) =>
        tables.users.filter(u => (sql.includes("u.status = 'deleted'") ? u.status === 'deleted' : u.status !== 'deleted'))],
      ['SELECT id, name, contact_email AS contactEmail', () => []],
    ],
  });
  // the delete's transaction, applied to the fake users table
  const conn = {
    beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(),
    execute: vi.fn(async (sql, params) => {
      executed.push([sql, params]);
      const user = t.users.find(u => u.id === params.at(-1));
      if (sql.includes('FOR UPDATE')) return [user ? [{ id: user.id, status: user.status }] : []];
      if (sql.startsWith("UPDATE users SET status = 'deleted'")) {
        Object.assign(user, { status: 'deleted', password_hash: params[0], email: null, phone: null, sponsor_id: null, sessionsValidFrom: Date.now() });
      }
      return [{ affectedRows: 1 }];
    }),
  };
  vi.spyOn(db.pool, 'getConnection').mockResolvedValue(conn);
});
afterEach(() => vi.restoreAllMocks());

const driver = () => t.users.find(u => u.id === 1);
async function deleteDriver(admin) {
  const page = await admin.get('/admin/manage-users/1/delete').expect(200);
  return admin.post('/admin/manage-users/1/delete').type('form').send({ token: formToken(page) });
}

describe('the confirm page', () => {
  test('Manage users offers Delete for others but not yourself, and the page lists what goes and what stays', async () => {
    const admin = await signIn('admin1');
    const list = (await admin.get('/admin/manage-users')).text;
    expect(list).toContain('href="/admin/manage-users/1/delete"');
    expect(list).not.toContain('href="/admin/manage-users/3/delete"');

    const page = (await admin.get('/admin/manage-users/1/delete').expect(200)).text;
    expect(page).toContain('2 sponsorships, including 150 points');
    expect(page).toContain('1 pending sponsor application');
    expect(page).toContain('the username itself, which no new account can take');
    expect(executed).toEqual([]);
  });
});

describe('deleting', () => {
  test('closes the account in one transaction: links spent, details cleared, sessions ended, history kept', async () => {
    const res = await deleteDriver(await signIn('admin1'));

    expect(res.status).toBe(303);
    const sqls = executed.map(([sql]) => sql);
    expect(sqls).toEqual(expect.arrayContaining([
      'DELETE FROM driver_sponsors WHERE driver_id = ?',
      "DELETE FROM sponsor_applications WHERE driver_id = ? AND status = 'pending'",
      'UPDATE setup_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
      'UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
      'UPDATE email_changes SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
    ]));
    expect(sqls.some(sql => /point_transactions|purchases|audit_events|login_attempts/.test(sql))).toBe(false);
    expect(driver()).toMatchObject({ status: 'deleted', password_hash: NO_PASSWORD, email: null, username: 'driver1', name: 'Dee Driver' });
    expect(t.audit).toEqual([{ type: 'account.deleted', actorId: 3, subjectId: 1, sponsorId: null, detail: 'driver driver1' }]);
  });

  test('the account is signed out everywhere and gets only the ordinary error at sign-in', async () => {
    const phone = await signIn('driver1');
    await new Promise(r => setTimeout(r, 3));
    await deleteDriver(await signIn('admin1'));

    await phone.get('/profile').expect(302);
    const page = await attempt('driver1', PASSWORD).expect(401);
    expect(page.text).toContain('Incorrect username or password.');
  });

  test('it leaves the list, shows under the Deleted filter with no controls, and nothing else can change it', async () => {
    const admin = await signIn('admin1');
    await deleteDriver(admin);

    expect((await admin.get('/admin/manage-users')).text).not.toContain('Dee Driver');
    const deleted = (await admin.get('/admin/manage-users?status=deleted')).text;
    expect(deleted).toContain('Dee Driver');
    expect(deleted).toContain('>deleted</span>');
    expect(deleted).not.toContain('action="/admin/manage-users/1/status"');
    await admin.get('/admin/manage-users/1/password').expect(409);
    await admin.get('/admin/manage-users/1/delete').expect(409);
  });
});

describe('what is refused', () => {
  test('deleting yourself, or the last administrator who can sign in, changes nothing', async () => {
    const admin = await signIn('admin1');
    await admin.get('/admin/manage-users/3/delete').expect(303);
    expect((await admin.get('/admin/manage-users')).text).toContain('You cannot delete your own account.');

    t.users.push({ id: 4, username: 'admin2', name: 'Al Admin', role: 'admin', status: 'active', sessionsValidFrom: 0, password_hash: 'x' });
    activeAdmins = 1;
    await admin.get('/admin/manage-users/4/delete').expect(303);
    expect((await admin.get('/admin/manage-users')).text).toContain('admin2 is the only administrator who can sign in');
    expect(executed).toEqual([]);
  });

  test('without the form token, by a driver, or signed out', async () => {
    const admin = await signIn('admin1');
    await admin.post('/admin/manage-users/1/delete').type('form').send({ token: 'made-up' }).expect(403);
    await (await signIn('sponsor1')).post('/admin/manage-users/1/delete').type('form').send({ token: 'x' }).expect(403);
    await request(app).post('/admin/manage-users/1/delete').type('form').send({}).expect(302);

    expect(executed).toEqual([]);
    expect(driver().status).toBe('active');
  });
});

describe('a sponsor deleting', () => {
  const sponsorDeletes = async (id) => {
    const sponsor = await signIn('sponsor1');
    return sponsor.post(`/accounts/${id}/delete`).type('form').send({ token: formToken(await sponsor.get('/profile')) });
  };

  test('one of its own sponsor users closes it the same way, audited with the organization', async () => {
    expect((await sponsorDeletes(5)).status).toBe(303);

    expect(t.users.find(u => u.id === 5)).toMatchObject({ status: 'deleted', email: null, sponsor_id: null });
    expect(t.audit).toEqual([{ type: 'account.deleted', actorId: 2, subjectId: 5, sponsorId: 7, detail: 'sponsor sam' }]);
  });

  test('a driver, itself, or someone outside the organization is refused and nothing is written', async () => {
    expect((await sponsorDeletes(1)).status).toBe(303);
    expect((await sponsorDeletes(2)).status).toBe(303);
    expect((await sponsorDeletes(3)).status).toBe(404);

    expect(executed).toEqual([]);
    expect(t.users.every(u => u.status === 'active')).toBe(true);
  });
});
