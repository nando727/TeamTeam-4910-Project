// aa-72 an admin sees who is locked out of signing in and lets them back in
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, attempt, formToken, PASSWORD, app } from './helpers/harness.js';

const LAPTOP = '198.51.100.9';
const SPONSORS = [{ id: 7, name: 'Northstar Freight', contactEmail: 'ops@northstar.test', status: 'active' }];

let db;
beforeEach(async () => {
  db = await fakeDb({
    answers: [
      ['SELECT COUNT(*) AS total FROM users u', (sql, p, t) => [{ total: t.users.length }]],
      ['SELECT u.id, u.name, u.email, u.username, u.role, u.status', (sql, p, t) => t.users],
      ['SELECT id, name, contact_email AS contactEmail', () => SPONSORS],
      ['SELECT user_id FROM setup_tokens', () => []],
      ['FROM users ORDER BY', (sql, p, t) => t.users],
    ],
  });
});
afterEach(() => vi.restoreAllMocks());

const lockOut = username => {
  for (let i = 0; i < 5; i += 1) db.attempts.push({ username, source: LAPTOP, success: false, at: Date.now() - 2000 });
};
const unlock = (agent, id, token, from) => agent.post(`/admin/manage-users/${id}/unlock`).type('form').send({ token, from });

describe('seeing who is locked out', () => {
  test('Manage users marks only the locked account and links to the locked users page, with no unlock in the rows', async () => {
    lockOut('driver1');
    const page = await (await signIn('admin1')).get('/admin/manage-users').expect(200);

    expect(page.text.match(/status-locked[^>]*>locked/g)).toHaveLength(1);
    expect(page.text).toContain('href="/admin/locked-users"');
    expect(page.text).not.toContain('/unlock');
  });

  test('the locked users page lists only accounts that cannot sign in, or says nobody is', async () => {
    const agent = await signIn('admin1');
    expect((await agent.get('/admin/locked-users').expect(200)).text).toMatch(/Nobody is locked out/);

    lockOut('driver1');
    const page = await agent.get('/admin/locked-users').expect(200);
    expect(page.text).toContain('/admin/manage-users/1/unlock');
    expect(page.text).not.toContain('sponsor1');
  });

  test('a driver cannot open the locked users page', async () => {
    await (await signIn('driver1')).get('/admin/locked-users').expect(403);
  });
});

describe('unlocking', () => {
  test('the user can sign in straight away, the admin returns to where they acted and is told, and it is recorded', async () => {
    lockOut('driver1');
    await attempt('driver1', PASSWORD, { from: LAPTOP }).expect(429);
    const agent = await signIn('admin1');
    const token = formToken(await agent.get('/admin/locked-users'));

    await unlock(agent, 1, token, 'locked-users').expect(303).expect('Location', '/admin/locked-users');

    await attempt('driver1', PASSWORD, { from: LAPTOP }).expect(302);
    expect((await agent.get('/admin/locked-users')).text).toContain('driver1 can sign in again.');
    expect(db.unlocks).toEqual([{ username: 'driver1', by: 3, at: expect.any(Number) }]);
  });

  test('from anywhere else it returns to Manage users', async () => {
    lockOut('driver1');
    const agent = await signIn('admin1');
    await unlock(agent, 1, formToken(await agent.get('/admin/manage-users')))
      .expect(303).expect('Location', '/admin/manage-users');
  });

  test('an account that is not locked is left alone, and the notice says so', async () => {
    const agent = await signIn('admin1');
    await unlock(agent, 1, formToken(await agent.get('/admin/manage-users')), 'locked-users').expect(303);

    expect((await agent.get('/admin/locked-users')).text).toMatch(/No change needed, driver1 is not locked out/);
    expect(db.unlocks).toEqual([]);
  });

  test.each([
    ['without the form token', async () => (await signIn('admin1')).post('/admin/manage-users/1/unlock').type('form').send({ token: 'made-up' }), 403],
    ['by a driver', async () => (await signIn('driver1')).post('/admin/manage-users/1/unlock').type('form').send({ token: 'x' }), 403],
    ['signed out', async () => request(app).post('/admin/manage-users/1/unlock').type('form').send({ token: 'x' }), 302],
  ])('is refused %s', async (_, send, status) => {
    lockOut('driver1');
    expect((await send()).status).toBe(status);
    expect(db.unlocks).toEqual([]);
  });
});
