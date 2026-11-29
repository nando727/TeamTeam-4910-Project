// usability an admin-created sponsor user always gets an organization, and a new
// organization links straight to adding its first sponsor user
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { hashPassword } = require('../src/auth/password');
const { app } = require('../src/app');

const SPONSORS = [
  { id: 5, name: 'Northstar Freight', contactEmail: 'ops@northstar.example', status: 'active' },
  { id: 6, name: 'Old Haul', contactEmail: 'old@haul.example', status: 'inactive' },
];

// the admin, a sponsor user with no organization, and one working for Northstar
const ACCOUNTS = {
  3: { id: 3, username: 'admin1', role: 'admin', status: 'active', name: null, email: null, sponsor_id: null },
  5: { id: 5, username: 'nora', role: 'sponsor', status: 'active', name: 'Nora', email: 'nora@x.example', sponsor_id: null },
  6: { id: 6, username: 'sam', role: 'sponsor', status: 'active', name: 'Sam', email: 'sam@x.example', sponsor_id: 5, sponsorNames: 'Northstar Freight' },
};

let adminHash;
let inserted;
let writes;   // [sql, params] of every UPDATE and audit insert

beforeAll(async () => { adminHash = await hashPassword('AdminPass1!'); });

beforeEach(() => {
  inserted = [];
  writes = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
    if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];
    if (sql.startsWith('SELECT id, username, password_hash')) {
      return params[0] === 'admin1' ? [{ id: 3, username: 'admin1', password_hash: adminHash, role: 'admin', status: 'active' }] : [];
    }
    if (sql.startsWith('INSERT INTO login_attempts')) return [];
    if (sql.includes('sessions_valid_from > FROM_UNIXTIME')) return [{ revoked: 0 }];
    if (sql.includes('FROM users WHERE id')) return ACCOUNTS[params[0]] ? [ACCOUNTS[params[0]]] : [];
    if (sql.startsWith('SELECT COUNT(*) AS total FROM users u')) return [{ total: 3 }];
    if (sql.startsWith('SELECT u.id, u.name, u.email, u.username, u.role, u.status')) return Object.values(ACCOUNTS);
    if (sql.startsWith('SELECT id, name, contact_email AS contactEmail, contact_phone')) return SPONSORS.filter(sp => sp.id === params[0]);
    if (sql.startsWith('SELECT user_id FROM setup_tokens')) return [];
    if (/^(UPDATE users|INSERT INTO audit_events)/.test(sql)) { writes.push([sql, params]); return { affectedRows: 1, insertId: 1 }; }
    if (sql.startsWith('SELECT UNIX_TIMESTAMP(sessions_valid_from)')) return [{ cutoff_ms: Date.now() }];
    if (sql.includes('FROM sponsors ORDER BY')) return SPONSORS;
    if (sql.startsWith('SELECT id FROM users WHERE email')) return [];
    if (sql.startsWith('INSERT INTO password_history')) return { insertId: 1 };
    if (sql.startsWith('SELECT id FROM password_history')) return [];
    if (sql.startsWith('INSERT INTO users')) { inserted.push(params); return { insertId: 42 }; }
    if (sql.startsWith('INSERT INTO setup_tokens')) return { insertId: 1 };
    if (sql.startsWith('INSERT INTO sponsors')) return { insertId: 7 };
    throw new Error(`Unexpected query: ${sql}`);
  });
});

afterEach(() => { vi.restoreAllMocks(); });

const tokenOf = page => page.text.match(/name="token" value="([^"]+)"/)[1];

async function admin() {
  const agent = request.agent(app);
  await agent.post('/login').type('form').send({ username: 'admin1', password: 'AdminPass1!' }).expect(302);
  return agent;
}

async function create(agent, fields) {
  const token = tokenOf(await agent.get('/admin/create-user'));
  return agent.post('/admin/create-user').type('form').send({
    token, name: 'Nora North', email: 'nora@northstar.example', username: 'nora', password: 'SponsorPass9!', ...fields,
  });
}

describe('the organization field', () => {
  test('offers active organizations only', async () => {
    const page = await (await admin()).get('/admin/create-user').expect(200);

    expect(page.text).toContain('<option value="5" >Northstar Freight</option>');
    expect(page.text).not.toContain('Old Haul');
  });

  test('a sponsor user is created in the chosen organization', async () => {
    const page = await create(await admin(), { role: 'sponsor', sponsorId: '5' });

    expect(page.status).toBe(200);
    expect(inserted).toHaveLength(1);
    expect(inserted[0][4]).toBe('sponsor');
    expect(inserted[0][5]).toBe(5);
    expect(page.text).toContain('<dt>Organization</dt><dd>Northstar Freight</dd>');
  });

  test.each([
    ['no organization', ''],
    ['an inactive organization', '6'],
    ['one that does not exist', '99'],
    ['something that is not an id', 'Northstar'],
  ])('a sponsor user with %s is refused and nothing is saved', async (_, sponsorId) => {
    const page = await create(await admin(), { role: 'sponsor', sponsorId });

    expect(page.status).toBe(400);
    expect(page.text).toContain('Choose the organization this sponsor user works for.');
    expect(inserted).toHaveLength(0);
  });

  test('a driver or admin never gets an organization, even if one is sent', async () => {
    const page = await create(await admin(), { role: 'driver', sponsorId: '5' });

    expect(page.status).toBe(200);
    expect(inserted[0][4]).toBe('driver');
    expect(inserted[0][5]).toBeNull();
  });

  test('with no active organizations the form says to create one first', async () => {
    const usual = db.query.getMockImplementation();
    db.query.mockImplementation((sql, params) => (sql.includes('FROM sponsors ORDER BY') ? [SPONSORS[1]] : usual(sql, params)));
    const page = await (await admin()).get('/admin/create-user').expect(200);

    expect(page.text).toContain('There are no active organizations yet.');
    expect(page.text).toContain('href="/admin/create-sponsor"');
  });
});

describe('from a new organization to its first sponsor user', () => {
  test('creating an organization links to adding its first sponsor user', async () => {
    const agent = await admin();
    const token = tokenOf(await agent.get('/admin/create-sponsor'));
    const page = await agent.post('/admin/create-sponsor').type('form').send({
      token, name: 'Coastal Carriers', contactEmail: 'ops@coastal.example', contactPhone: '864-555-0100', address: '1 Dock St',
    }).expect(200);

    expect(page.text).toContain('href="/admin/create-user?role=sponsor&amp;sponsor=7"');
  });

  test('that link opens the form with Sponsor and the organization already chosen', async () => {
    const page = await (await admin()).get('/admin/create-user?role=sponsor&sponsor=5').expect(200);

    expect(page.text).toContain('<option value="sponsor" selected>');
    expect(page.text).toContain('<option value="5" selected>Northstar Freight</option>');
  });

  test('a made-up role or organization in the link is ignored', async () => {
    const page = await (await admin()).get('/admin/create-user?role=owner&sponsor=5').expect(200);

    expect(page.text).not.toMatch(/<option value="\w+" selected>/);
  });
});

// just enough DOM for site.js: the role select and the organization block
function runSite(role) {
  const control = { value: role, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } };
  const block = { hidden: false, getAttribute: name => ({ 'data-show-for': 'role', 'data-show-value': 'sponsor' })[name] };
  const document = {
    getElementById: id => (id === 'role' ? control : null),
    querySelector: () => null,
    querySelectorAll: selector => (selector === '[data-show-for]' ? [block] : []),
    addEventListener() {},
  };
  vm.runInNewContext(readFileSync(new URL('../public/site.js', import.meta.url), 'utf8'), { document, window: { addEventListener() {} } });
  return { block, choose: value => { control.value = value; control.listeners.change(); } };
}

describe('the field shows only for sponsor users', () => {
  test('hidden until Sponsor is chosen, and hidden again for another role', () => {
    const { block, choose } = runSite('');
    expect(block.hidden).toBe(true);

    choose('sponsor');
    expect(block.hidden).toBe(false);

    choose('driver');
    expect(block.hidden).toBe(true);
  });

  test('a form sent back with Sponsor already chosen shows it straight away', () => {
    expect(runSite('sponsor').block.hidden).toBe(false);
  });
});

describe('a sponsor user with no organization', () => {
  const assign = async (agent, id, sponsorId, token) => agent.post(`/admin/manage-users/${id}/organization`).type('form')
    .send({ token: token ?? tokenOf(await agent.get(`/admin/manage-users/${id}/organization`)), sponsorId });

  test('Manage users marks it, and every sponsor user gets a link to assign or change the organization', async () => {
    const page = (await (await admin()).get('/admin/manage-users').expect(200)).text;

    expect(page.match(/>No organization</g)).toHaveLength(1);
    expect(page).toContain('href="/admin/manage-users/5/organization">Assign organization');
    expect(page).toContain('href="/admin/manage-users/6/organization">Change organization');
  });

  test('assigning one links them, is audited, and signs them out so it applies at once', async () => {
    const agent = await admin();
    const res = await assign(agent, 5, '5');

    expect(res.status).toBe(303);
    expect(writes.find(([sql]) => sql.startsWith('UPDATE users SET sponsor_id'))[1]).toEqual([5, 5]);
    expect(writes.find(([sql]) => sql.startsWith('INSERT INTO audit_events'))[1]).toEqual(['organization.changed', 3, 5, 5, 'none to Northstar Freight']);
    expect(writes.some(([sql]) => sql.startsWith('UPDATE users SET sessions_valid_from'))).toBe(true);
    expect((await agent.get('/admin/manage-users')).text).toContain('nora now works for Northstar Freight.');
  });

  test('an inactive or made-up organization is refused and nothing is written', async () => {
    const agent = await admin();
    for (const sponsorId of ['6', '99', '']) {
      const res = await assign(agent, 5, sponsorId);
      expect(res.status).toBe(400);
      expect(res.text).toContain('Choose an active organization.');
    }
    expect(writes).toEqual([]);
  });

  test('only sponsor users have an organization, and the change needs the form token', async () => {
    const agent = await admin();
    await agent.get('/admin/manage-users/3/organization').expect(400);
    expect((await assign(agent, 5, '5', 'made-up')).status).toBe(403);
    expect(writes).toEqual([]);
  });
});
