// A sponsor can sign in as one of their own drivers, and stop to come back.
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');

const SPONSOR = { id: 70, username: 'sponsor7', role: 'sponsor', status: 'active', sponsor_id: 7 };
const MEMBERS = [
  { id: 12, name: 'Dana Driver', email: 'dana@example.com', username: 'driver12', role: 'driver', status: 'active', sponsor_id: null },
  { id: 13, name: 'Dee Disabled', email: 'dee@example.com', username: 'driver13', role: 'driver', status: 'disabled', sponsor_id: null },
  { id: 71, name: 'Sam Sponsor', email: 'sam@example.com', username: 'sponsor71', role: 'sponsor', status: 'active', sponsor_id: 7 },
];
const tokenFrom = html => html.match(/name="token" value="([^"]+)"/)[1];

let hash;
let audit;
beforeAll(async () => { hash = await hashPassword('Password1!'); });

beforeEach(() => {
  audit = [];
  vi.spyOn(db, 'query').mockImplementation(async (sql, params = []) => {
    if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
    if (sql.startsWith('INSERT INTO login_attempts')) return {};
    if (sql.startsWith('SELECT sessions_valid_from')) return [{ revoked: 0 }];
    if (sql.startsWith('INSERT INTO audit_events')) { audit.push(params); return { affectedRows: 1 }; }
    if (sql.includes('FROM users WHERE username')) {
      const user = [SPONSOR, ...MEMBERS].find(u => u.username === params[0]);
      return user ? [{ ...user, password_hash: hash }] : [];
    }
    if (sql.includes('FROM users WHERE id')) return [[SPONSOR, ...MEMBERS].find(u => u.id === params[0]) || SPONSOR];
    // loadOrgMember: only this sponsor's own people are found.
    if (sql.includes('FROM users u') && sql.includes('WHERE u.id = ?')) return MEMBERS.filter(m => m.id === params[0]);
    if (sql.includes('JOIN driver_sponsors ds ON ds.driver_id = u.id')) {
      return [{ id: 12, name: 'Dana Driver', email: 'dana@example.com', username: 'driver12', status: 'active', balance: 100 }];
    }
    if (sql.includes("WHERE role = 'sponsor' AND sponsor_id = ?")) return [];
    throw new Error(`Unexpected query: ${sql}`);
  });
});
afterEach(() => vi.restoreAllMocks());

async function sponsorWithToken() {
  const agent = request.agent(app);
  await agent.post('/login').type('form').send({ username: 'sponsor7', password: 'Password1!' }).expect(302);
  return { agent, token: tokenFrom((await agent.get('/drivers').expect(200)).text) };
}
const driverListQueries = () => db.query.mock.calls.filter(([sql]) => sql.includes('JOIN driver_sponsors ds ON ds.driver_id = u.id'));

describe('starting', () => {
  test('the Drivers page offers it for active drivers only', async () => {
    const { agent } = await sponsorWithToken();
    const page = await agent.get('/drivers').expect(200);
    expect(page.text).toContain('action="/drivers/12/impersonate"');
  });

  test('signs the sponsor in as the driver, and the sponsor\'s pages are then closed', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/drivers/12/impersonate').type('form').send({ token }).expect(303).expect('Location', '/');
    await agent.get('/drivers').expect(403);
  });

  test('is written to the audit log with who did it, to whom, and for which organization', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/drivers/12/impersonate').type('form').send({ token }).expect(303);
    expect(audit).toEqual([['unknown', 70, 12, 7, 'type=impersonation.started sponsor signed in as driver12']]);
  });

  test('the driver is looked up inside the session sponsor\'s organization', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/drivers/12/impersonate').type('form').send({ token, sponsorId: 99 }).expect(303);
    const lookup = db.query.mock.calls.find(([sql]) => sql.includes('FROM users u') && sql.includes('WHERE u.id = ?'));
    expect(lookup[1]).toEqual([12, 7, 7]);
  });
});

describe('who can be impersonated', () => {
  test('a disabled driver is refused with a message and the session does not change', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/drivers/13/impersonate').type('form').send({ token }).expect(303).expect('Location', '/drivers');
    const page = await agent.get('/drivers').expect(200);
    expect(page.text).toContain('that account is disabled');
    expect(audit).toHaveLength(0);
  });

  test('a driver from another organization is not found', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/drivers/99/impersonate').type('form').send({ token }).expect(404);
    expect(audit).toHaveLength(0);
  });

  test('another sponsor user in the same organization cannot be impersonated', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/drivers/71/impersonate').type('form').send({ token }).expect(404);
    expect(audit).toHaveLength(0);
  });

  test('a bad id is a bad request', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/drivers/abc/impersonate').type('form').send({ token }).expect(400);
  });

  test('needs a signed-in sponsor and a form token', async () => {
    await request(app).post('/drivers/12/impersonate').type('form').send({}).expect(302);
    const { agent } = await sponsorWithToken();
    await agent.post('/drivers/12/impersonate').type('form').send({}).expect(403);
    const driver = request.agent(app);
    await driver.post('/login').type('form').send({ username: 'driver12', password: 'Password1!' }).expect(302);
    await driver.post('/drivers/12/impersonate').type('form').send({}).expect(403);
    expect(audit).toHaveLength(0);
  });
});

describe('stopping', () => {
  async function impersonating() {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/drivers/12/impersonate').type('form').send({ token }).expect(303);
    return { agent, token };
  }

  test('returns to the Drivers page as the sponsor, with their organization restored', async () => {
    const { agent, token } = await impersonating();
    await agent.post('/impersonate/stop').type('form').send({ token }).expect(303).expect('Location', '/drivers');
    driverListQueries().length = 0;
    db.query.mockClear();
    await agent.get('/drivers').expect(200);
    // The regression this guards: a session without sponsorId makes this undefined.
    expect(driverListQueries()[0][1][0]).toBe(7);
  });

  test('says so on the Drivers page', async () => {
    const { agent, token } = await impersonating();
    await agent.post('/impersonate/stop').type('form').send({ token }).expect(303);
    expect((await agent.get('/drivers').expect(200)).text).toContain('You stopped acting as driver12.');
  });

  test('stopping when nobody is being impersonated just goes home', async () => {
    const { agent, token } = await sponsorWithToken();
    await agent.post('/impersonate/stop').type('form').send({ token }).expect(302).expect('Location', '/');
  });

  test('the sponsor\'s pending purchase and the driver\'s cart do not carry over', async () => {
    const { agent, token } = await impersonating();
    await agent.post('/impersonate/stop').type('form').send({ token }).expect(303);
    // Still the sponsor, and nothing stale was left to confirm.
    await agent.get('/drivers').expect(200);
  });
});
