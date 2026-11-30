// A sponsor can name one of their rules as the reason for a point change.
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');
const { ruleAdjustment } = require('../src/sponsors/rules');

afterEach(() => vi.restoreAllMocks());

describe('unit: turning a rule into an adjustment', () => {
  const rule = { id: 3, title: 'Late delivery', points: -30 };

  test('a blank amount uses the rule\'s points and the reason names the rule', () => {
    expect(ruleAdjustment(rule, '', '')).toEqual({ amount: -30, reason: 'Rule: Late delivery' });
    expect(ruleAdjustment(rule, undefined, undefined)).toEqual({ amount: -30, reason: 'Rule: Late delivery' });
    expect(ruleAdjustment(rule, '   ', null)).toEqual({ amount: -30, reason: 'Rule: Late delivery' });
  });

  test('a typed amount overrides the rule\'s points', () => {
    expect(ruleAdjustment(rule, '-5', '')).toEqual({ amount: -5, reason: 'Rule: Late delivery' });
  });

  test('the sponsor\'s own note follows the rule name', () => {
    expect(ruleAdjustment(rule, '', ' Two hours late ')).toEqual({ amount: -30, reason: 'Rule: Late delivery: Two hours late' });
  });

  test('the reason is cut to the 255 characters the history table holds', () => {
    const { reason } = ruleAdjustment({ ...rule, title: 'T'.repeat(200) }, '', 'n'.repeat(200));
    expect(reason).toHaveLength(255);
    expect(reason.startsWith('Rule: TTT')).toBe(true);
  });

  test('a typed amount that is not a number is passed on for the store to refuse', () => {
    expect(Number.isNaN(ruleAdjustment(rule, 'abc', '').amount)).toBe(true);
  });
});

describe('the point adjustment form with a rule', () => {
  let hash;
  let conn;
  let rule;
  beforeAll(async () => { hash = await hashPassword('Password1!'); });

  beforeEach(() => {
    rule = { id: 3, title: 'Late delivery', points: -30 };
    conn = {
      beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(),
      execute: vi.fn(async sql => (sql.startsWith('SELECT') ? [[{ point_balance: 100, name: 'Demo' }]] : [{ insertId: 42, affectedRows: 1 }])),
    };
    vi.spyOn(db.pool, 'getConnection').mockResolvedValue(conn);
    vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
      if (sql.startsWith('SELECT id, title, points FROM rules WHERE id = ?')) return rule ? [rule] : [];
      if (sql.startsWith('SELECT id, title, points, description FROM rules WHERE sponsor_id = ?')) {
        return [{ id: 3, title: 'Late delivery', points: -30, description: 'Arrived after the window' }];
      }
      if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
      if (sql.includes('FROM users')) return [{ id: 1, username: params[0], role: params[0], status: 'active', sponsor_id: 7, password_hash: hash }];
      if (sql.startsWith('INSERT INTO login_attempts')) return {};
      if (sql.includes('FROM driver_sponsors')) return [{ id: 12, displayName: 'Driver Twelve', username: 'driver12', balance: 100 }];
      throw new Error(`Unexpected query: ${sql}`);
    });
  });

  async function sponsorWithToken() {
    const agent = request.agent(app);
    await agent.post('/login').type('form').send({ username: 'sponsor', password: 'Password1!' }).expect(302);
    const page = await agent.get('/points').expect(200);
    return { agent, page, token: page.text.match(/name="token" value="([^"]+)"/)[1] };
  }
  const history = () => conn.execute.mock.calls.filter(([sql]) => sql.includes('INSERT INTO point_transactions'));

  test('the form offers the sponsor\'s rules', async () => {
    const { page } = await sponsorWithToken();
    expect(page.text).toContain('name="ruleId"');
    expect(page.text).toContain('Late delivery');
  });

  test('a typed amount and a note are kept alongside the rule', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/points').send({ token, driverId: 12, ruleId: 3, amount: '-5', reason: 'Only slightly late' }).expect(302);
    expect(history()[0][1]).toEqual([12, 7, 1, -5, 'Only slightly late']);
  });

  test('a rule that is not this sponsor\'s changes nothing and says so', async () => {
    rule = null;
    const { agent, token } = await sponsorWithToken();
    await agent.post('/points').send({ token, driverId: 12, ruleId: 999, amount: '25', reason: 'Sneaky' }).expect(302);
    expect(history()).toHaveLength(0);
    expect((await agent.get('/points').expect(200)).text).toContain('That rule was not found.');
  });

  test('without a rule the form works as it always has', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/points').send({ token, driverId: 12, amount: 25, reason: 'Reward' }).expect(302);
    expect(history()[0][1]).toEqual([12, 7, 1, 25, 'Reward']);
  });
});
