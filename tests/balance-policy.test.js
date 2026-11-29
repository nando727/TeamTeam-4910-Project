// A sponsor decides what happens to a driver's points when the driver leaves:
// forfeit them, or hold them and give them back if the driver rejoins.
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');
const {
  POLICIES, DEFAULT_POLICY, getBalancePolicy, setBalancePolicy, applyBalancePolicy, restoreHeldBalance,
} = require('../src/sponsors/balance-policy');
const { removeDriverSponsor } = require('../src/memberships/store');

afterEach(() => vi.restoreAllMocks());

// A transaction connection that answers the queries the policy code makes.
function fakeConn({ balance = 260, policy = 'forfeit', member = true, held = null } = {}) {
  const calls = [];
  return {
    calls,
    beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(),
    execute: vi.fn(async (sql, params) => {
      calls.push([sql, params]);
      if (sql.startsWith('SELECT point_balance FROM driver_sponsors')) return [member ? [{ point_balance: balance }] : []];
      if (sql.startsWith('SELECT balance_policy FROM sponsors')) return [[{ balance_policy: policy }]];
      if (sql.startsWith('SELECT s.name')) return [member ? [{ name: 'Demo Sponsor' }] : []];
      if (sql.includes('FROM held_balances')) return [held === null ? [] : [{ points: held }]];
      return [{ affectedRows: 1 }];
    }),
  };
}
const ran = (conn, text) => conn.calls.filter(([sql]) => sql.includes(text));

describe('unit: the stored policy', () => {
  beforeEach(() => { vi.spyOn(db, 'query').mockResolvedValue([]); });

  test('there are two policies and forfeit is the default', () => {
    expect(Object.keys(POLICIES)).toEqual(['forfeit', 'hold']);
    expect(DEFAULT_POLICY).toBe('forfeit');
  });

  test('a sponsor with no usable setting gets the default', async () => {
    expect(await getBalancePolicy(7)).toBe('forfeit');
    db.query.mockResolvedValueOnce([{ balance_policy: null }]);
    expect(await getBalancePolicy(7)).toBe('forfeit');
    db.query.mockResolvedValueOnce([{ balance_policy: 'something else' }]);
    expect(await getBalancePolicy(7)).toBe('forfeit');
  });

  test('reads the sponsor\'s own choice', async () => {
    db.query.mockResolvedValueOnce([{ balance_policy: 'hold' }]);
    expect(await getBalancePolicy(7)).toBe('hold');
    expect(db.query.mock.calls[0][1]).toEqual([7]);
  });

  test('saves only a known policy', async () => {
    expect(await setBalancePolicy(7, 'hold')).toBe(true);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE sponsors SET balance_policy = ? WHERE id = ?'), ['hold', 7]);
    db.query.mockClear();
    for (const bad of ['', 'keep', 'HOLD', 'toString', null, undefined, 5]) expect(await setBalancePolicy(7, bad)).toBe(false);
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('unit: applying the policy when a driver leaves', () => {
  test('forfeit sets nothing aside', async () => {
    const conn = fakeConn({ policy: 'forfeit' });
    expect(await applyBalancePolicy(conn, { driverId: 1, sponsorId: 7 })).toEqual({ policy: 'forfeit', balance: 260 });
    expect(ran(conn, 'held_balances')).toHaveLength(0);
  });

  test('hold keeps the balance for this driver and this sponsor, adding to anything already held', async () => {
    const conn = fakeConn({ policy: 'hold', balance: 260 });
    expect(await applyBalancePolicy(conn, { driverId: 1, sponsorId: 7 })).toEqual({ policy: 'hold', balance: 260 });
    const [sql, params] = ran(conn, 'INSERT INTO held_balances')[0];
    expect(params).toEqual([1, 7, 260, 260]);
    expect(sql).toContain('ON DUPLICATE KEY UPDATE points = points + ?');
  });

  test('hold with nothing to hold writes nothing', async () => {
    const conn = fakeConn({ policy: 'hold', balance: 0 });
    await applyBalancePolicy(conn, { driverId: 1, sponsorId: 7 });
    expect(ran(conn, 'held_balances')).toHaveLength(0);
  });

  test('a driver who is not a member is reported as null and nothing else is read', async () => {
    const conn = fakeConn({ member: false });
    expect(await applyBalancePolicy(conn, { driverId: 1, sponsorId: 7 })).toBeNull();
    expect(ran(conn, 'balance_policy')).toHaveLength(0);
  });

  test('an unrecognised stored policy behaves like forfeit', async () => {
    const conn = fakeConn({ policy: 'garbage', balance: 50 });
    expect((await applyBalancePolicy(conn, { driverId: 1, sponsorId: 7 })).policy).toBe('forfeit');
    expect(ran(conn, 'held_balances')).toHaveLength(0);
  });

  test('the balance is read under a row lock', async () => {
    const conn = fakeConn();
    await applyBalancePolicy(conn, { driverId: 1, sponsorId: 7 });
    expect(ran(conn, 'SELECT point_balance')[0][0]).toContain('FOR UPDATE');
  });
});

describe('unit: restoring held points on rejoin', () => {
  test('nothing held means nothing is written', async () => {
    const conn = fakeConn({ held: null });
    expect(await restoreHeldBalance(conn, { driverId: 1, sponsorId: 7 })).toBe(0);
    expect(conn.calls).toHaveLength(1);
  });

  test('held points are added to the new membership and the hold is cleared', async () => {
    const conn = fakeConn({ held: 300 });
    expect(await restoreHeldBalance(conn, { driverId: 1, sponsorId: 7 })).toBe(300);
    expect(ran(conn, 'UPDATE driver_sponsors')[0][1]).toEqual([300, 1, 7]);
    expect(ran(conn, 'UPDATE driver_sponsors')[0][0]).toContain('point_balance = point_balance + ?');
    expect(ran(conn, 'DELETE FROM held_balances')[0][1]).toEqual([1, 7]);
  });
});

describe('unit: removing a driver applies the policy in the same transaction', () => {
  test('under hold the points are set aside before the membership row goes', async () => {
    const conn = fakeConn({ policy: 'hold', balance: 260 });
    vi.spyOn(db.pool, 'getConnection').mockResolvedValue(conn);
    expect(await removeDriverSponsor(1, 7)).toBe(true);
    const order = conn.calls.map(([sql]) => sql);
    const held = order.findIndex(sql => sql.startsWith('INSERT INTO held_balances'));
    const removed = order.findIndex(sql => sql.startsWith('DELETE FROM driver_sponsors'));
    expect(held).toBeGreaterThan(-1);
    expect(held).toBeLessThan(removed);
    expect(order.some(sql => sql.startsWith('INSERT INTO sponsor_removal_alerts'))).toBe(true);
    expect(conn.commit).toHaveBeenCalledOnce();
    expect(conn.rollback).not.toHaveBeenCalled();
  });

  test('under forfeit nothing is held', async () => {
    const conn = fakeConn({ policy: 'forfeit' });
    vi.spyOn(db.pool, 'getConnection').mockResolvedValue(conn);
    expect(await removeDriverSponsor(1, 7)).toBe(true);
    expect(ran(conn, 'held_balances')).toHaveLength(0);
    expect(ran(conn, 'DELETE FROM driver_sponsors')).toHaveLength(1);
  });

  test('if the hold cannot be saved the driver is not removed', async () => {
    const conn = fakeConn({ policy: 'hold', balance: 260 });
    const original = conn.execute.getMockImplementation();
    conn.execute.mockImplementation(async (sql, params) => {
      if (sql.startsWith('INSERT INTO held_balances')) throw new Error('write failed');
      return original(sql, params);
    });
    vi.spyOn(db.pool, 'getConnection').mockResolvedValue(conn);
    await expect(removeDriverSponsor(1, 7)).rejects.toThrow('write failed');
    expect(ran(conn, 'DELETE FROM driver_sponsors')).toHaveLength(0);
    expect(conn.commit).not.toHaveBeenCalled();
    expect(conn.rollback).toHaveBeenCalledOnce();
    expect(conn.release).toHaveBeenCalledOnce();
  });

  test('a driver who is not a member is a no-op that never reads the policy', async () => {
    const conn = fakeConn({ member: false });
    vi.spyOn(db.pool, 'getConnection').mockResolvedValue(conn);
    expect(await removeDriverSponsor(1, 7)).toBe(false);
    expect(ran(conn, 'balance_policy')).toHaveLength(0);
    expect(ran(conn, 'DELETE FROM driver_sponsors')).toHaveLength(0);
  });
});

const SPONSOR = { id: 70, username: 'sponsor7', role: 'sponsor', status: 'active', sponsor_id: 7 };
const DRIVER = { id: 12, username: 'driver12', role: 'driver', status: 'active', sponsor_id: null };
const ORG = { id: 7, name: 'Northstar Freight', contact_email: 'ops@northstar.test', contact_phone: '555-0100', address: '1 Depot Rd', status: 'active' };
const tokenFrom = html => html.match(/name="token" value="([^"]+)"/)[1];

describe('the balance policy setting', () => {
  let hash;
  let stored;
  beforeAll(async () => { hash = await hashPassword('Password1!'); });

  beforeEach(() => {
    stored = 'forfeit';
    vi.spyOn(db, 'query').mockImplementation(async (sql, params = []) => {
      if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
      if (sql.startsWith('INSERT INTO login_attempts')) return {};
      if (sql.startsWith('SELECT sessions_valid_from')) return [{ revoked: 0 }];
      if (sql.includes('FROM users WHERE username')) {
        const user = [SPONSOR, DRIVER].find(u => u.username === params[0]);
        return user ? [{ ...user, password_hash: hash }] : [];
      }
      if (sql.includes('FROM users WHERE id')) return [[SPONSOR, DRIVER].find(u => u.id === params[0]) || SPONSOR];
      if (sql.startsWith('UPDATE sponsors SET balance_policy')) { stored = params[0]; return { affectedRows: 1 }; }
      if (sql.startsWith('SELECT balance_policy FROM sponsors')) return [{ balance_policy: stored }];
      if (sql.startsWith('SELECT id, name, contact_email, contact_phone, address, status FROM sponsors')) return [ORG];
      if (sql.startsWith('SELECT id, title, points, description FROM rules WHERE sponsor_id = ?')) return [];
      if (sql.includes("WHERE role = 'sponsor' AND sponsor_id = ?")) return [];
      if (sql.includes('JOIN driver_sponsors ds ON ds.driver_id = u.id')) return [];
      if (sql.includes('FROM sponsor_point_rates WHERE sponsor_id = ?')) return [{ points_per_dollar: 10 }];
      throw new Error(`Unexpected query: ${sql}`);
    });
  });

  async function login(username) {
    const agent = request.agent(app);
    await agent.post('/login').type('form').send({ username, password: 'Password1!' }).expect(302);
    return agent;
  }
  async function sponsorWithToken() {
    const agent = await login('sponsor7');
    return { agent, page: await agent.get('/organization').expect(200) };
  }

  test('the organization page offers the choice and marks the current one', async () => {
    const { page } = await sponsorWithToken();
    expect(page.text).toContain('When a driver leaves');
    expect(page.text).toMatch(/value="forfeit" checked/);
    expect(page.text).not.toMatch(/value="hold" checked/);
  });

  test('saving hold stores it for the signed-in sponsor and shows it selected', async () => {
    const { agent, page } = await sponsorWithToken();
    await agent.post('/organization/balance-policy').type('form').send({ token: tokenFrom(page.text), policy: 'hold', sponsorId: 99 })
      .expect(302).expect('Location', '/organization');
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE sponsors SET balance_policy'), ['hold', 7]);
    expect((await agent.get('/organization').expect(200)).text).toMatch(/value="hold" checked/);
  });

  test('a value that is not one of the policies saves nothing', async () => {
    const { agent, page } = await sponsorWithToken();
    await agent.post('/organization/balance-policy').type('form').send({ token: tokenFrom(page.text), policy: 'keep-everything' }).expect(302);
    expect(db.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE sponsors SET balance_policy'))).toBe(false);
    expect(stored).toBe('forfeit');
  });

  test('needs a sponsor login and a form token', async () => {
    await request(app).post('/organization/balance-policy').type('form').send({ policy: 'hold' }).expect(302);
    const { agent } = await sponsorWithToken();
    await agent.post('/organization/balance-policy').type('form').send({ policy: 'hold' }).expect(403);
    const driver = await login('driver12');
    await driver.post('/organization/balance-policy').type('form').send({ policy: 'hold' }).expect(403);
    expect(stored).toBe('forfeit');
  });
});
