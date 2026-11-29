// A sponsor decides what a point is worth: points per dollar, shown to the
// sponsor as a dollar value per point.
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');
const { dollarsPerPoint } = require('../src/sponsors/rules');

afterEach(() => vi.restoreAllMocks());

describe('unit: dollars per point', () => {
  test.each([
    [10, '$0.10'], [100, '$0.01'], [1, '$1.00'], [3, '$0.3333'], [10000, '$0.0001'], ['25', '$0.04'],
  ])('%j points per dollar is %s a point', (rate, label) => {
    expect(dollarsPerPoint(rate)).toBe(label);
  });

  test.each([0, -5, 'abc', null, undefined, NaN, Infinity])('%j has no value', rate => {
    expect(dollarsPerPoint(rate)).toBeNull();
  });
});

const SPONSOR = { id: 70, username: 'sponsor7', role: 'sponsor', status: 'active', sponsor_id: 7 };
const DRIVER = { id: 12, username: 'driver12', role: 'driver', status: 'active', sponsor_id: null };
const ORG = { id: 7, name: 'Northstar Freight', contact_email: 'ops@northstar.test', contact_phone: '555-0100', address: '1 Depot Rd', status: 'active' };
const tokenFrom = html => html.match(/name="token" value="([^"]+)"/)[1];

describe('the conversion rate form', () => {
  let hash;
  beforeAll(async () => { hash = await hashPassword('Password1!'); });

  beforeEach(() => {
    vi.spyOn(db, 'query').mockImplementation(async (sql, params = []) => {
      if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
      if (sql.startsWith('INSERT INTO login_attempts')) return {};
      if (sql.startsWith('SELECT sessions_valid_from')) return [{ revoked: 0 }];
      if (sql.includes('FROM users WHERE username')) {
        const user = [SPONSOR, DRIVER].find(u => u.username === params[0]);
        return user ? [{ ...user, password_hash: hash }] : [];
      }
      if (sql.includes('FROM users WHERE id')) return [[SPONSOR, DRIVER].find(u => u.id === params[0]) || SPONSOR];
      if (sql.startsWith('INSERT INTO sponsor_point_rates')) return { affectedRows: 1 };
      if (sql.startsWith('SELECT id, name, contact_email, contact_phone, address, status FROM sponsors')) return [ORG];
      if (sql.startsWith('SELECT id, title, points, description FROM rules WHERE sponsor_id = ?')) return [];
      if (sql.includes("WHERE role = 'sponsor' AND sponsor_id = ?")) return [];
      if (sql.includes('JOIN driver_sponsors ds ON ds.driver_id = u.id')) return [];
      if (sql.includes('FROM sponsor_point_rates WHERE sponsor_id = ?')) return [{ points_per_dollar: 10 }];
      if (sql.startsWith('SELECT balance_policy FROM sponsors')) return [{ balance_policy: 'forfeit' }];
      throw new Error(`Unexpected query: ${sql}`);
    });
  });

  async function sponsorWithToken() {
    const agent = request.agent(app);
    await agent.post('/login').type('form').send({ username: 'sponsor7', password: 'Password1!' }).expect(302);
    return { agent, token: tokenFrom((await agent.get('/organization').expect(200)).text) };
  }
  const saved = () => db.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO sponsor_point_rates'));

  test('saves the rate for the signed-in sponsor, whatever sponsor the form names', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/catalog/rate').type('form').send({ token, rate: '25', sponsorId: 99 }).expect(303).expect('Location', '/catalog');
    expect(saved()).toHaveLength(1);
    expect(saved()[0][1]).toEqual([7, 25, 25]);
  });

  test('goes back to the organization page when the change was made there', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/catalog/rate').type('form').send({ token, rate: '50', returnTo: '/organization' }).expect(303).expect('Location', '/organization');
    await agent.post('/catalog/rate').type('form').send({ token, rate: '50', returnTo: 'https://example.com/' }).expect(303).expect('Location', '/catalog');
  });

  test.each(['0', '-5', '10001', '1.5', 'abc', ''])('rate %j is refused and nothing is saved', async rate => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/catalog/rate').type('form').send({ token, rate }).expect(400);
    expect(saved()).toHaveLength(0);
  });

  test('the limits themselves are accepted', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/catalog/rate').type('form').send({ token, rate: '1' }).expect(303);
    await agent.post('/catalog/rate').type('form').send({ token, rate: '10000' }).expect(303);
    expect(saved().map(([, params]) => params[1])).toEqual([1, 10000]);
  });

  test('needs a sponsor login and a form token', async () => {
    await request(app).post('/catalog/rate').type('form').send({ rate: '25' }).expect(302);
    const { agent } = await sponsorWithToken();
    await agent.post('/catalog/rate').type('form').send({ rate: '25' }).expect(403);
    const driver = request.agent(app);
    await driver.post('/login').type('form').send({ username: 'driver12', password: 'Password1!' }).expect(302);
    await driver.post('/catalog/rate').type('form').send({ rate: '25' }).expect(403);
    expect(saved()).toHaveLength(0);
  });
});
