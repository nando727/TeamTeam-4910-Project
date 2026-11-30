// A sponsor can see other organizations' rulesets, to compare with their own.
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');
const { listOtherRulesets } = require('../src/sponsors/rules');

afterEach(() => vi.restoreAllMocks());

// What the LEFT JOIN returns: one row per rule, and one row with no rule for an
// organization that has none yet.
const ROWS = [
  { sponsor_id: 8, name: 'Alpine Haulage', points_per_dollar: 20, rule_id: 1, title: 'Safe driving', points: 25, description: 'A week without incidents' },
  { sponsor_id: 8, name: 'Alpine Haulage', points_per_dollar: 20, rule_id: 2, title: 'Speeding', points: -40, description: 'Over the limit' },
  { sponsor_id: 9, name: 'Bluebird Freight', points_per_dollar: null, rule_id: null, title: null, points: null, description: null },
];

describe('unit: listing other organizations\' rules', () => {
  beforeEach(() => { vi.spyOn(db, 'query').mockResolvedValue(ROWS); });

  test('groups the rows by organization and keeps organizations with no rules', async () => {
    const result = await listOtherRulesets(7);
    expect(result).toEqual([
      {
        id: 8, name: 'Alpine Haulage', pointsPerDollar: 20,
        rules: [
          { id: 1, title: 'Safe driving', points: 25, description: 'A week without incidents' },
          { id: 2, title: 'Speeding', points: -40, description: 'Over the limit' },
        ],
      },
      { id: 9, name: 'Bluebird Freight', pointsPerDollar: null, rules: [] },
    ]);
  });

  test('leaves out the sponsor\'s own organization and inactive ones', async () => {
    await listOtherRulesets(7);
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toContain("s.status = 'active'");
    expect(sql).toContain('s.id <> ?');
    expect(params).toEqual([7]);
  });

  test('shares no contact details', async () => {
    await listOtherRulesets(7);
    expect(db.query.mock.calls[0][0]).not.toMatch(/contact|address|email|phone/i);
  });

  test('a name filter is a literal match, so % and _ are not wildcards', async () => {
    await listOtherRulesets(7, { name: '50%_off' });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toContain('s.name LIKE ?');
    expect(params).toEqual([7, '%50\\%\\_off%']);
  });

  test('no name filter adds no condition', async () => {
    await listOtherRulesets(7, { name: null });
    expect(db.query.mock.calls[0][0]).not.toContain('LIKE');
  });
});

const SPONSOR = { id: 70, username: 'sponsor7', role: 'sponsor', status: 'active', sponsor_id: 7 };
const DRIVER = { id: 12, username: 'driver12', role: 'driver', status: 'active', sponsor_id: null };

describe('the other organizations page', () => {
  let hash;
  let rows;
  beforeAll(async () => { hash = await hashPassword('Password1!'); });

  beforeEach(() => {
    rows = ROWS;
    vi.spyOn(db, 'query').mockImplementation(async (sql, params = []) => {
      if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
      if (sql.startsWith('INSERT INTO login_attempts')) return {};
      if (sql.startsWith('SELECT sessions_valid_from')) return [{ revoked: 0 }];
      if (sql.includes('FROM users WHERE username')) {
        const user = [SPONSOR, DRIVER].find(u => u.username === params[0]);
        return user ? [{ ...user, password_hash: hash }] : [];
      }
      if (sql.includes('FROM users WHERE id')) return [[SPONSOR, DRIVER].find(u => u.id === params[0]) || SPONSOR];
      if (sql.includes('LEFT JOIN sponsor_point_rates')) return rows;
      throw new Error(`Unexpected query: ${sql}`);
    });
  });

  async function login(username) {
    const agent = request.agent(app);
    await agent.post('/login').type('form').send({ username, password: 'Password1!' }).expect(302);
    return agent;
  }

  test('shows each organization with its point value and rules', async () => {
    const sponsor = await login('sponsor7');
    const page = await sponsor.get('/other-rules').expect(200);
    for (const text of ['Alpine Haulage', 'Safe driving', 'Over the limit', 'Bluebird Freight', 'No rules yet.']) {
      expect(page.text).toContain(text);
    }
    expect(page.text).toContain('+25');
    expect(page.text).toContain('-40');
    expect(page.text).toContain('20 points');
  });

  test('rule text from other organizations is escaped', async () => {
    rows = [{ ...ROWS[0], description: '<script>alert(1)</script>' }];
    const sponsor = await login('sponsor7');
    const page = await sponsor.get('/other-rules').expect(200);
    expect(page.text).not.toContain('<script>alert(1)</script>');
    expect(page.text).toContain('&lt;script&gt;');
  });

  test('is for signed-in sponsors only', async () => {
    await request(app).get('/other-rules').expect(302);
    const driver = await login('driver12');
    await driver.get('/other-rules').expect(403);
  });
});
