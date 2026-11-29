// The sponsor Drivers page filters by name, balance and, now, account status.
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');
const { listDriversForSponsor } = require('../src/sponsors/accounts');

afterEach(() => vi.restoreAllMocks());

describe('unit: the driver list query', () => {
  beforeEach(() => { vi.spyOn(db, 'query').mockResolvedValue([]); });
  const last = () => db.query.mock.calls[db.query.mock.calls.length - 1];

  test('with no filters it is just the sponsor', async () => {
    await listDriversForSponsor(7);
    expect(last()[1]).toEqual([7]);
    expect(last()[0]).not.toContain('u.status = ?');
  });

  test('a status filter compares the account status and comes after the other filters', async () => {
    await listDriversForSponsor(7, { status: 'disabled' });
    expect(last()[0]).toContain('u.status = ?');
    expect(last()[1]).toEqual([7, 'disabled']);
  });

  test('every filter combines with AND, and the status is the last parameter', async () => {
    await listDriversForSponsor(7, { name: 'theo', minBalance: 100, maxBalance: 2000, status: 'active' });
    expect(last()[1]).toEqual([7, '%theo%', 100, 2000, 'active']);
    expect(last()[0]).toContain('AND');
  });

  test('a status of null or empty adds no condition', async () => {
    await listDriversForSponsor(7, { status: null });
    await listDriversForSponsor(7, { status: '' });
    for (const [sql, params] of db.query.mock.calls) {
      expect(sql).not.toContain('u.status = ?');
      expect(params).toEqual([7]);
    }
  });

  test('a name with % or _ is matched literally', async () => {
    await listDriversForSponsor(7, { name: '100%_sure' });
    expect(last()[1]).toEqual([7, '%100\\%\\_sure%']);
  });
});

const SPONSOR = { id: 70, username: 'sponsor7', role: 'sponsor', status: 'active', sponsor_id: 7 };

describe('the Drivers page filter', () => {
  let hash;
  beforeAll(async () => { hash = await hashPassword('Password1!'); });

  beforeEach(() => {
    vi.spyOn(db, 'query').mockImplementation(async (sql, params = []) => {
      if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
      if (sql.startsWith('INSERT INTO login_attempts')) return {};
      if (sql.startsWith('SELECT sessions_valid_from')) return [{ revoked: 0 }];
      if (sql.includes('FROM users WHERE username')) return params[0] === 'sponsor7' ? [{ ...SPONSOR, password_hash: hash }] : [];
      if (sql.includes('FROM users WHERE id')) return [SPONSOR];
      if (sql.includes('JOIN driver_sponsors ds ON ds.driver_id = u.id')) {
        return [{ id: 12, name: 'Dana Driver', email: 'dana@example.com', username: 'driver12', status: 'disabled', balance: 100 }];
      }
      if (sql.includes("WHERE role = 'sponsor' AND sponsor_id = ?")) return [];
      throw new Error(`Unexpected query: ${sql}`);
    });
  });

  async function sponsor() {
    const agent = request.agent(app);
    await agent.post('/login').type('form').send({ username: 'sponsor7', password: 'Password1!' }).expect(302);
    return agent;
  }
  const driverQuery = () => db.query.mock.calls.filter(([sql]) => sql.includes('JOIN driver_sponsors ds ON ds.driver_id = u.id')).pop();

  test('offers every status and keeps the chosen one selected', async () => {
    const agent = await sponsor();
    const page = await agent.get('/drivers?status=disabled').expect(200);
    for (const status of ['active', 'disabled', 'revoked']) expect(page.text).toContain(`value="${status}"`);
    expect(page.text).toMatch(/value="disabled" selected/);
  });

  test('passes the status to the list for the signed-in sponsor', async () => {
    const agent = await sponsor();
    await agent.get('/drivers?status=disabled&sponsorId=99').expect(200);
    expect(driverQuery()[1]).toEqual([7, 'disabled']);
  });

  test('combines with the name filter', async () => {
    const agent = await sponsor();
    await agent.get('/drivers?name=dana&status=active').expect(200);
    expect(driverQuery()[1]).toEqual([7, '%dana%', 'active']);
  });

  test('a status that does not exist is ignored rather than passed to the database', async () => {
    const agent = await sponsor();
    await agent.get('/drivers?status=%27%20OR%201%3D1%20--').expect(200);
    expect(driverQuery()[1]).toEqual([7]);
    await agent.get('/drivers?status=ACTIVE').expect(200);
    expect(driverQuery()[1]).toEqual([7]);
  });

  test('no status shows every driver', async () => {
    const agent = await sponsor();
    await agent.get('/drivers').expect(200);
    expect(driverQuery()[1]).toEqual([7]);
  });
});
