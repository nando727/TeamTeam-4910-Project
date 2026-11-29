import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, test, expect, vi } from 'vitest';
import request from 'supertest';
const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const purchases = require('../src/purchases/store');
const { hashPassword } = require('../src/auth/password');
let hash, order, conn, cancelled, balance, member, withinWindow;
beforeAll(async () => { hash = await hashPassword('Password1!'); });
beforeEach(() => {
  cancelled = false; balance = 100; member = true; withinWindow = true;
  order = { id: 5, item: '<Reward>', sponsorId: 7, sponsorName: 'Northstar', points: 250, amountCents: 2499,
    purchasedAt: new Date('2026-11-29T12:00:00Z'), cancellationDeadline: new Date('2026-11-30T12:00:00Z') };
  conn = {
    beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(),
    execute: vi.fn(async (sql, params) => {
      if (sql.includes('FROM purchases WHERE')) {
        expect(params).toEqual([5, 21]);
        return [[{ ...order, withinWindow: Number(withinWindow) }]];
      }
      if (sql.includes('FROM purchase_cancellations')) return [cancelled ? [{ purchase_id: 5 }] : []];
      if (sql.includes('FROM driver_sponsors')) return [member ? [{ point_balance: balance }] : []];
      if (sql.startsWith('INSERT INTO point_transactions')) return [{ insertId: 19 }];
      return [{ affectedRows: 1 }];
    }),
  };
  vi.spyOn(db.pool, 'getConnection').mockResolvedValue(conn);
  vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
    if (sql.includes('latest_failure')) return [{ failures: 0 }];
    if (sql.startsWith('INSERT INTO login_attempts')) return {};
    if (sql.startsWith('SELECT sessions_valid_from')) return [{ revoked: 0 }];
    if (sql.includes('FROM users WHERE username')) return [{ id: 21, username: params[0], role: params[0] === 'sponsor' ? 'sponsor' : 'driver', status: 'active', password_hash: hash }];
    if (sql.includes('FROM purchases p JOIN sponsors')) {
      expect(sql).toContain('p.id = ? AND p.driver_id = ?');
      if (params[0] !== 5 || params[1] !== 21) return [];
      return [{ ...order, withinWindow: Number(withinWindow), isMember: Number(member),
        cancelledAt: cancelled ? new Date('2026-11-29T13:00:00Z') : null, refundedPoints: cancelled ? 250 : null }];
    }
    throw new Error(sql);
  });
});
afterEach(() => vi.restoreAllMocks());
async function login(role = 'driver') {
  const agent = request.agent(app);
  await agent.post('/login').type('form').send({ username: role, password: 'Password1!' }).expect(302);
  return agent;
}
const field = (page, name) => page.text.match(new RegExp(`name="${name}" value="([^"]+)"`))[1];
const writes = () => conn.execute.mock.calls.filter(([sql]) => /^(INSERT|UPDATE)/.test(sql));

test('details are driver-only, scoped to their purchase, and show the saved cost and status', async () => {
  await request(app).get('/driver/orders/5').expect(302);
  const sponsor = await login('sponsor');
  await sponsor.get('/driver/orders/5').expect(403);
  const driver = await login();
  const page = await driver.get('/driver/orders/5?driverId=99').expect(200);
  expect(page.text).toContain('&lt;Reward&gt;');
  expect(page.text).toContain('250 points');
  expect(page.text).toContain('$24.99');
  expect(page.text).toContain('Placed');
  expect(page.text).toContain('/driver/orders/5/cancel');
  await driver.get('/driver/orders/999').expect(404);
  await driver.get('/driver/orders/5junk').expect(404);
  expect(writes()).toHaveLength(0);
});

test('confirmation page changes nothing; confirmed cancellation refunds the original cost exactly once', async () => {
  const driver = await login();
  const page = await driver.get('/driver/orders/5/cancel').expect(200);
  expect(page.text).toContain('Confirm cancellation');
  expect(page.text).toContain('Keep purchase');
  expect(writes()).toHaveLength(0);
  const form = { token: field(page, 'token'), confirmation: field(page, 'confirmation'), points: 99999, sponsorId: 99 };
  await driver.post('/driver/orders/5/cancel').type('form').send(form).expect(303);
  expect(conn.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO point_transactions'), [21, 7, 21, 250, 'Refund for cancelled purchase #5']);
  expect(conn.execute).toHaveBeenCalledWith(expect.stringContaining('UPDATE driver_sponsors'), [350, 21, 7]);
  expect(conn.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO purchase_cancellations'), [5, 250]);
  expect(conn.commit).toHaveBeenCalledTimes(1);
  cancelled = true;
  const done = await driver.get('/driver/orders/5').expect(200);
  expect(done.text).toContain('Purchase cancelled successfully');
  expect(done.text).toContain('Cancelled');
  expect(done.text).toContain('Points refunded');
  await driver.post('/driver/orders/5/cancel').type('form').send(form).expect(303);
  expect(conn.commit).toHaveBeenCalledTimes(1);
});

test('missing CSRF or confirmation cannot cancel; visiting Keep purchase invalidates confirmation', async () => {
  const driver = await login();
  const page = await driver.get('/driver/orders/5/cancel').expect(200);
  const token = field(page, 'token'), confirmation = field(page, 'confirmation');
  await driver.post('/driver/orders/5/cancel').send({ confirmation }).expect(403);
  await driver.get('/driver/orders/5').expect(200);
  await driver.post('/driver/orders/5/cancel').send({ token, confirmation }).expect(303);
  expect(db.pool.getConnection).not.toHaveBeenCalled();
});

test.each(['expired', 'removed', 'cancelled'])('%s purchases cannot be cancelled in the UI or store', async state => {
  withinWindow = state !== 'expired'; member = state !== 'removed'; cancelled = state === 'cancelled';
  const driver = await login();
  const page = await driver.get('/driver/orders/5/cancel').expect(200);
  expect(page.text).not.toContain('Confirm cancellation</button>');
  await expect(purchases.cancelPurchase(21, 5)).rejects.toMatchObject({ status: 409 });
  expect(writes()).toHaveLength(0);
  expect(conn.rollback).toHaveBeenCalled();
});

test('a cancellation that expires after the confirmation page is refused at submission', async () => {
  const driver = await login();
  const page = await driver.get('/driver/orders/5/cancel').expect(200);
  withinWindow = false;
  await driver.post('/driver/orders/5/cancel').send({ token: field(page, 'token'), confirmation: field(page, 'confirmation') }).expect(303);
  expect((await driver.get('/driver/orders/5')).text).toContain('24-hour cancellation window has ended');
  expect(writes()).toHaveLength(0);
});

test('a foreign purchase is refused by the locked query without a refund', async () => {
  conn.execute.mockResolvedValueOnce([[]]);
  await expect(purchases.cancelPurchase(21, 99)).rejects.toMatchObject({ status: 404 });
  expect(writes()).toHaveLength(0);
});

test('a failure saving cancellation rolls back the refund and never commits', async () => {
  const original = conn.execute.getMockImplementation();
  conn.execute.mockImplementation(async (sql, params) => {
    if (sql.startsWith('INSERT INTO purchase_cancellations')) throw new Error('database unavailable');
    return original(sql, params);
  });
  await expect(purchases.cancelPurchase(21, 5)).rejects.toThrow('database unavailable');
  expect(conn.rollback).toHaveBeenCalledTimes(1);
  expect(conn.commit).not.toHaveBeenCalled();
  expect(conn.release).toHaveBeenCalledTimes(1);
});

test('a database outage produces cancellation-specific recovery instructions', async () => {
  const driver = await login();
  const page = await driver.get('/driver/orders/5/cancel').expect(200);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.pool.getConnection.mockRejectedValue(new Error('offline'));
  const result = await driver.post('/driver/orders/5/cancel').send({ token: field(page, 'token'), confirmation: field(page, 'confirmation') }).expect(503);
  expect(result.text).toContain('could not confirm the cancellation result');
  expect(result.text).not.toContain('cancelled successfully');
});
