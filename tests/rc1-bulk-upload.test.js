// RC#1 bulk upload against the spec's rules, with sample files
// stories 28220, 28229, 28234, 28236, 28237, 28240, plus rules 2, 4 and 5 and the sponsor page
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, formToken, USERS, app } from './helpers/harness.js';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { BulkLoader } = require('../src/bulk/loader');
const { parseText } = require('../src/bulk/parser');
const { clearOutbox } = require('../src/mail/mailer');

const ADMIN_SAMPLE = `O|New Organization
D|New Organization|Joe|Driver|me@email.com
S|New Organization|Jill|Sponsor|jill@mail.com|100|New Driver
D|Existing Organization|Tom|Smith|tom887@gmail.com
O|NewOrganization2
D|ExistingOrganization|New|Driver|some@email.com
`;
const SPONSOR_SAMPLE = `D||Joe|Driver|me@email.com||
S||Jill|Sponsor|jill@mail.com|100|New Driver
D||Tom|Smith|tom887@gmail.com
D||New|Driver|some@email.com
`;

let t;            // fake tables from the harness
let orgs;         // sponsors
let members;      // [driverId, sponsorId]
let points;       // point_transactions params
beforeEach(async () => {
  clearOutbox();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  orgs = [{ id: 7, name: 'Existing Organization', status: 'active' }, { id: 8, name: 'ExistingOrganization', status: 'active' }];
  members = [];
  points = [];
  t = await fakeDb({
    users: { ...USERS, sponsor1: { ...USERS.sponsor1, sponsor_id: 7 } },
    answers: [
      ['FROM sponsors ORDER BY', () => orgs],
      ['INSERT INTO sponsors', (sql, [name]) => { orgs.push({ id: 20 + orgs.length, name, status: 'active' }); return { insertId: 19 + orgs.length }; }],
      ['SELECT id FROM users WHERE username = ?', (sql, [name], tables) => tables.users.filter(u => u.username === name)],
      ['SELECT id, username, role, sponsor_id FROM users WHERE email', (sql, [email], tables) => tables.users.filter(u => u.email === email)],
      ['INSERT INTO users', (sql, [name, email, username, password_hash, role, sponsor_id], tables) => {
        const id = 100 + tables.users.length;
        tables.users.push({ id, name, email, username, password_hash, role, sponsor_id, status: 'active', sessionsValidFrom: 0 });
        return { insertId: id };
      }],
      ['INSERT INTO driver_sponsors', (sql, [driverId, sponsorId]) => {
        if (members.some(([d, s]) => d === driverId && s === sponsorId)) return { affectedRows: 0 };
        members.push([driverId, sponsorId]);
        return { affectedRows: 1 };
      }],
    ],
  });
  const conn = {
    beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(),
    execute: vi.fn(async (sql, params) => {
      if (sql.includes('FOR UPDATE')) return [members.some(([d, s]) => d === params[0] && s === params[1]) ? [{ point_balance: 0 }] : []];
      if (sql.includes('INSERT INTO point_transactions')) { points.push(params); return [{ insertId: points.length }]; }
      return [{ affectedRows: 1 }];
    }),
  };
  vi.spyOn(db.pool, 'getConnection').mockResolvedValue(conn);
});
afterEach(() => { vi.restoreAllMocks(); clearOutbox(); });

const user = email => t.users.find(u => u.email === email);
async function run(actor, text) {
  const loader = new BulkLoader({ actor, linkFor: raw => `http://x/setup/${raw}` });
  await loader.start();
  for (const item of parseText(text)) await loader.apply(item);
  return loader;
}
const ADMIN = { id: 3, role: 'admin', sponsorId: null };
const SPONSOR = { id: 2, role: 'sponsor', sponsorId: 7 };

describe("the professor's sample files load with no errors", () => {
  test('admin sample: organizations created, existing ones used, the S row\'s points flagged (28234)', async () => {
    const { results, summary } = await run(ADMIN, ADMIN_SAMPLE);

    expect(results.map(r => r.status)).toEqual(['created', 'created', 'flagged', 'created', 'created', 'created']);
    expect(summary.errors).toBe(0);
    expect(results[2].message).toContain('points were ignored, sponsor users do not hold points');
    expect(user('jill@mail.com')).toMatchObject({ role: 'sponsor', sponsor_id: orgs.find(o => o.name === 'New Organization').id });
    expect(user('tom887@gmail.com')).toMatchObject({ role: 'driver' });
    expect(members).toContainEqual([user('tom887@gmail.com').id, 7]);
    expect(points).toEqual([]);
  });

  test('sponsor sample: every row loads into the sponsor\'s own organization (rule 2)', async () => {
    const { results, summary } = await run(SPONSOR, SPONSOR_SAMPLE);

    expect(results.map(r => r.status)).toEqual(['created', 'flagged', 'created', 'created']);
    expect(summary.errors).toBe(0);
    expect(user('jill@mail.com')).toMatchObject({ role: 'sponsor', sponsor_id: 7 });
    expect(members.map(([, s]) => s)).toEqual([7, 7, 7]);
  });
});

describe('rule 4: an existing driver gets the points', () => {
  test('a driver outside the organization joins it and gets the points, recorded with date, sponsor and reason (28237)', async () => {
    const { results, summary } = await run(ADMIN, 'D|Existing Organization|Dee|Driver|dee@example.com|50|Clean inspection');

    expect(results[0]).toMatchObject({ status: 'updated', message: expect.stringContaining('joined Existing Organization with +50 points') });
    expect(members).toEqual([[1, 7]]);
    expect(points).toEqual([[1, 7, 3, 50, 'Clean inspection']]);
    expect(summary).toMatchObject({ driversUpdated: 1, driverUsers: 0, pointChanges: 1 });
  });

  test('a member just gets the points; with no points and nothing to change the row is skipped', async () => {
    members.push([1, 7]);
    const { results } = await run(SPONSOR, 'D||Dee|Driver|dee@example.com|-10|Late paperwork\nD||Dee|Driver|dee@example.com');

    expect(results.map(r => r.status)).toEqual(['updated', 'skipped']);
    expect(points).toEqual([[1, 7, 2, -10, 'Late paperwork']]);
    expect(members).toEqual([[1, 7]]);
  });

  test("an email that belongs to a sponsor or admin is an error, never turned into a driver", async () => {
    const { results } = await run(ADMIN, 'D|Existing Organization|Ada|Admin|ada@example.com|5|Bonus');

    expect(results[0]).toMatchObject({ status: 'error', message: 'ada@example.com belongs to a admin account, not a driver.' });
    expect(points).toEqual([]);
  });
});

describe('the other RC#1 stories', () => {
  test('28236, 28240: a new driver is created, accepted without an application, given the points, and sent a setup link', async () => {
    const { results } = await run(ADMIN, 'D|Existing Organization|Nia|New|nia@example.com|25|Welcome');

    expect(results[0]).toMatchObject({ status: 'created', setupLink: expect.stringMatching(/^http:\/\/x\/setup\//) });
    expect(members).toEqual([[user('nia@example.com').id, 7]]);
    expect(points).toHaveLength(1);
    expect(t.setups).toHaveLength(1);
  });

  test('28220: an O row for an existing organization is skipped; 28229: a bad row is reported and the next still loads', async () => {
    const { results } = await run(ADMIN, 'O|Existing Organization\nX|nonsense\nD|Existing Organization|Nia|New|nia@example.com');

    expect(results.map(r => r.status)).toEqual(['skipped', 'error', 'created']);
    expect(results[1].message).toContain('Unknown row type "X"');
  });

  test('rule 3: an existing sponsor user is skipped, not duplicated', async () => {
    const { results } = await run(SPONSOR, 'S||Sam|Sponsor|sam@example.com');
    expect(results[0]).toMatchObject({ status: 'skipped', message: 'Sponsor user sponsor1 already exists in Existing Organization.' });
  });

  test('an admin row with no organization is an error, the sponsor format is only for sponsors', async () => {
    const { results } = await run(ADMIN, 'D||Joe|Driver|joe@example.com');
    expect(results[0]).toMatchObject({ status: 'error', message: 'Missing organization name.' });
  });
});

describe('the sponsor page', () => {
  const upload = async (agent, text) => {
    const token = formToken(await agent.get('/organization/bulk-upload'));
    return agent.post('/organization/bulk-upload').field('token', token).attach('file', Buffer.from(text), 'drivers.txt');
  };

  test('a sponsor gets the sponsor format and uploads into its own organization', async () => {
    const sponsor = await signIn('sponsor1');
    const page = (await sponsor.get('/organization/bulk-upload').expect(200)).text;
    expect(page).toContain('D||first name|last name|email|[points]|[reason]');
    expect(page).not.toContain('O|organization name');

    const res = await upload(sponsor, SPONSOR_SAMPLE);
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/Rows with errors<\/span><span class="total__value[^"]*">0</);
    expect(members.map(([, s]) => s)).toEqual([7, 7, 7]);
  });

  test('a driver or admin is refused, and a sponsor with no organization is told why', async () => {
    await (await signIn('driver1')).get('/organization/bulk-upload').expect(403);
    await (await signIn('admin1')).get('/organization/bulk-upload').expect(403);
    t.users.find(u => u.username === 'sponsor1').sponsor_id = null;
    const page = await (await signIn('sponsor1')).get('/organization/bulk-upload').expect(403);
    expect(page.text).toContain('not linked to a sponsor organization');
  });

  test('the sponsor sample file downloads', async () => {
    const res = await (await signIn('sponsor1')).get('/organization/bulk-upload/sample.txt').expect(200);
    expect(res.text).toContain('S||Jill|Sponsor|jill.sponsor@example.com|100|New Driver');
  });
});
