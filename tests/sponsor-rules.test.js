// Sponsor rules: add, change the points on, and remove rules; two rules with
// the same name are refused; a driver sees their sponsor's rules.
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');
const {
  DuplicateRuleError, parseRuleTitle, parseRuleDescription, parseRulePoints,
  addRule, updateRulePoints, removeRule, listRules, findRule,
} = require('../src/sponsors/rules');

afterEach(() => vi.restoreAllMocks());

describe('unit: rule input parsing', () => {
  test.each([
    ['25', 25], ['-10', -10], ['+5', 5], [' 7 ', 7], ['1000000', 1000000], ['-1000000', -1000000],
    ['0', null], ['-0', null], ['1000001', null], ['1.5', null], ['abc', null], ['', null], [25, null], [undefined, null],
  ])('points %j parse to %j', (input, expected) => {
    expect(parseRulePoints(input)).toBe(expected);
  });

  test('a title is trimmed, required, and up to 255 characters', () => {
    expect(parseRuleTitle('  Safe driving ')).toBe('Safe driving');
    expect(parseRuleTitle('x'.repeat(255))).toHaveLength(255);
    for (const bad of ['', '   ', 'x'.repeat(256), 5, undefined]) expect(parseRuleTitle(bad)).toBeNull();
  });

  test('a description is trimmed, required, and up to 2000 characters', () => {
    expect(parseRuleDescription(' No incidents ')).toBe('No incidents');
    expect(parseRuleDescription('x'.repeat(2000))).toHaveLength(2000);
    for (const bad of ['', '  ', 'x'.repeat(2001), null]) expect(parseRuleDescription(bad)).toBeNull();
  });
});

describe('unit: rule queries', () => {
  beforeEach(() => { vi.spyOn(db, 'query').mockResolvedValue([]); });

  test('a new rule is checked for its name first, then inserted for that sponsor', async () => {
    await addRule(7, { title: 'Safe driving', points: 25, description: 'No incidents' });
    expect(db.query).toHaveBeenNthCalledWith(1, expect.stringContaining('SELECT id FROM rules WHERE sponsor_id = ? AND title = ?'), [7, 'Safe driving']);
    expect(db.query).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT INTO rules'), [7, 'Safe driving', 25, 'No incidents']);
  });

  test('a second rule with the same name is refused before anything is written', async () => {
    db.query.mockResolvedValueOnce([{ id: 1 }]);
    const attempt = addRule(7, { title: 'Safe driving', points: 25, description: 'x' });
    await expect(attempt).rejects.toBeInstanceOf(DuplicateRuleError);
    await expect(attempt).rejects.toThrow('Safe driving');
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('two requests racing past the check are still caught by the unique index', async () => {
    db.query.mockResolvedValueOnce([]).mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' }));
    await expect(addRule(7, { title: 'Safe driving', points: 25, description: 'x' })).rejects.toBeInstanceOf(DuplicateRuleError);
  });

  test('any other database error is not disguised as a duplicate', async () => {
    db.query.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('connection lost'));
    await expect(addRule(7, { title: 'A', points: 1, description: 'x' })).rejects.toThrow('connection lost');
  });

  test('changing points returns the rule as it was and updates only that sponsor\'s row', async () => {
    db.query.mockResolvedValueOnce([{ id: 5, title: 'Late delivery', points: -10 }]);
    expect(await updateRulePoints(7, 5, -30)).toEqual({ id: 5, title: 'Late delivery', points: -10 });
    expect(db.query).toHaveBeenNthCalledWith(2, expect.stringContaining('UPDATE rules SET points = ? WHERE id = ? AND sponsor_id = ?'), [-30, 5, 7]);
  });

  test('another sponsor\'s rule is not found, and nothing is updated', async () => {
    expect(await updateRulePoints(7, 99, 10)).toBeNull();
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][1]).toEqual([99, 7]);
  });

  test('removing reports whether a row went, and is scoped by sponsor', async () => {
    db.query.mockResolvedValueOnce({ affectedRows: 1 }).mockResolvedValueOnce({ affectedRows: 0 });
    expect(await removeRule(7, 5)).toBe(true);
    expect(await removeRule(7, 5)).toBe(false);
    expect(db.query.mock.calls[0][1]).toEqual([5, 7]);
    expect(db.query.mock.calls[0][0]).toContain('sponsor_id = ?');
  });

  test('listing and finding use the sponsor given, in the right parameter order', async () => {
    await listRules(7);
    expect(db.query.mock.calls[0][1]).toEqual([7]);
    await findRule(7, 5);
    expect(db.query.mock.calls[1][1]).toEqual([5, 7]);
  });
});

const SPONSOR = { id: 70, username: 'sponsor7', role: 'sponsor', status: 'active', sponsor_id: 7 };
const DRIVER = { id: 12, username: 'driver12', role: 'driver', status: 'active', sponsor_id: null };
const ORG = { id: 7, name: 'Northstar Freight', contact_email: 'ops@northstar.test', contact_phone: '555-0100', address: '1 Depot Rd', status: 'active' };
const tokenFrom = html => html.match(/name="token" value="([^"]+)"/)[1];

describe('sponsor rule pages', () => {
  let hash;
  let rules;
  let foundRule;
  let duplicate;
  beforeAll(async () => { hash = await hashPassword('Password1!'); });

  beforeEach(() => {
    rules = [{ id: 5, title: 'Safe driving', points: 25, description: 'No incidents for a week' }];
    foundRule = { id: 5, title: 'Safe driving', points: 25 };
    duplicate = false;
    vi.spyOn(db, 'query').mockImplementation(async (sql, params = []) => {
      if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
      if (sql.startsWith('INSERT INTO login_attempts')) return {};
      if (sql.startsWith('SELECT sessions_valid_from')) return [{ revoked: 0 }];
      if (sql.includes('FROM users WHERE username')) {
        const user = [SPONSOR, DRIVER].find(u => u.username === params[0]);
        return user ? [{ ...user, password_hash: hash }] : [];
      }
      if (sql.includes('FROM users WHERE id')) return [[SPONSOR, DRIVER].find(u => u.id === params[0]) || SPONSOR];
      if (sql.startsWith('SELECT id FROM rules WHERE sponsor_id = ? AND title = ?')) return duplicate ? [{ id: 9 }] : [];
      if (sql.startsWith('INSERT INTO rules')) return { affectedRows: 1 };
      if (sql.startsWith('SELECT id, title, points FROM rules WHERE id = ?')) return foundRule ? [foundRule] : [];
      if (sql.startsWith('UPDATE rules SET points')) return { affectedRows: 1 };
      if (sql.startsWith('DELETE FROM rules')) return { affectedRows: 1 };
      if (sql.startsWith('SELECT id, title, points, description FROM rules WHERE sponsor_id = ?')) return rules;
      // The organization page, where the rule forms live.
      if (sql.startsWith('SELECT id, name, contact_email, contact_phone, address, status FROM sponsors')) return [ORG];
      if (sql.includes("WHERE role = 'sponsor' AND sponsor_id = ?")) return [];
      if (sql.includes('JOIN driver_sponsors ds ON ds.driver_id = u.id')) return [];
      if (sql.includes('FROM sponsor_point_rates WHERE sponsor_id = ?')) return [{ points_per_dollar: 10 }];
      if (sql.startsWith('SELECT balance_policy FROM sponsors')) return [{ balance_policy: 'forfeit' }];
      // The driver's rules page.
      if (sql.includes('FROM driver_sponsors')) return [{ id: 7, name: 'Northstar Freight' }];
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
    return { agent, token: tokenFrom((await agent.get('/organization').expect(200)).text) };
  }
  const calls = prefix => db.query.mock.calls.filter(([sql]) => sql.startsWith(prefix));

  test('a sponsor adds a rule for their own organization, whatever the form says', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/organization/rules').type('form')
      .send({ token, title: ' Safe driving ', pointValue: '25', description: 'No incidents', sponsorId: 99 })
      .expect(303).expect('Location', '/organization');
    expect(calls('INSERT INTO rules')).toHaveLength(1);
    expect(calls('INSERT INTO rules')[0][1]).toEqual([7, 'Safe driving', 25, 'No incidents']);
  });

  test('a rule can take points away', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/organization/rules').type('form').send({ token, title: 'Speeding', pointValue: '-40', description: 'Over the limit' }).expect(303);
    expect(calls('INSERT INTO rules')[0][1]).toEqual([7, 'Speeding', -40, 'Over the limit']);
  });

  test('a name the sponsor already has is refused and nothing is inserted', async () => {
    duplicate = true;
    const { agent, token } = await sponsorWithToken();
    await agent.post('/organization/rules').type('form').send({ token, title: 'Safe driving', pointValue: '25', description: 'Again' }).expect(303);
    expect(calls('INSERT INTO rules')).toHaveLength(0);
    const page = await agent.get('/organization').expect(200);
    expect(page.text).toContain('You already have a rule named');
  });

  test.each([
    ['zero points', { pointValue: '0' }],
    ['text for points', { pointValue: 'lots' }],
    ['too many points', { pointValue: '1000001' }],
    ['no title', { title: '  ' }],
    ['no description', { description: '' }],
  ])('%s is refused and nothing is inserted', async (_name, bad) => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/organization/rules').type('form')
      .send({ token, title: 'Safe driving', pointValue: '25', description: 'No incidents', ...bad }).expect(303);
    expect(calls('SELECT id FROM rules')).toHaveLength(0);
    expect(calls('INSERT INTO rules')).toHaveLength(0);
  });

  test('changing the points on a rule updates it for this sponsor only', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/organization/rules/5/points').type('form').send({ token, pointValue: '-15', sponsorId: 99 }).expect(303).expect('Location', '/organization');
    expect(calls('UPDATE rules SET points')[0][1]).toEqual([-15, 5, 7]);
  });

  test('a rule that is not this sponsor\'s cannot be changed or removed', async () => {
    foundRule = null;
    const { agent, token } = await sponsorWithToken();
    await agent.post('/organization/rules/99/points').type('form').send({ token, pointValue: '10' }).expect(303);
    expect(calls('UPDATE rules')).toHaveLength(0);
    // Removal is guarded in the SQL itself: the sponsor id is part of the DELETE.
    await agent.post('/organization/rules/99/delete').type('form').send({ token }).expect(303);
    expect(calls('DELETE FROM rules')[0][0]).toContain('AND sponsor_id = ?');
    expect(calls('DELETE FROM rules')[0][1]).toEqual([99, 7]);
  });

  test('removing a rule deletes it from this sponsor only', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/organization/rules/5/delete').type('form').send({ token }).expect(303);
    expect(calls('DELETE FROM rules')[0][1]).toEqual([5, 7]);
  });

  test('a rule id that is not a number is a bad request', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/organization/rules/abc/points').type('form').send({ token, pointValue: '10' }).expect(400);
    await agent.post('/organization/rules/abc/delete').type('form').send({ token }).expect(400);
  });

  test('every rule action needs a signed-in sponsor and a form token', async () => {
    await request(app).post('/organization/rules').type('form').send({ title: 'x' }).expect(302);
    const { agent } = await sponsorWithToken();
    await agent.post('/organization/rules').type('form').send({ title: 'x', pointValue: '5', description: 'y' }).expect(403);
    await agent.post('/organization/rules/5/delete').type('form').send({}).expect(403);
    const driver = await login('driver12');
    await driver.post('/organization/rules').type('form').send({ title: 'x', pointValue: '5', description: 'y' }).expect(403);
    expect(calls('INSERT INTO rules')).toHaveLength(0);
  });

  test('a driver sees their own sponsor\'s rules, looked up from their membership', async () => {
    const driver = await login('driver12');
    const page = await driver.get('/my-rules').expect(200);
    expect(page.text).toContain('Safe driving');
    expect(page.text).toContain('No incidents for a week');
    expect(calls('SELECT id, title, points, description FROM rules')[0][1]).toEqual([7]);
  });

  test('a sponsor user is turned away from the driver rules page', async () => {
    const sponsor = await login('sponsor7');
    await sponsor.get('/my-rules').expect(403);
  });
});
