// aa-2 each role gets its own homepage, aa-4 logout ends the session
// aa-45 to aa-47 the wrong role is refused and told why, and no session means log in
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, signIn, formToken, USERS, app } from './helpers/harness.js';

const ABOUT = { id: 1, team_name: 'F26-Team13', app_version: '1.0.0', release_date: new Date('2026-09-15'), description: 'Driver rewards' };
const NEW_USER = { name: 'Mallory', email: 'mallory@example.com', username: 'mallory', password: 'LongEnoughPass1!', role: 'admin' };
const NEW_SPONSOR = { name: 'Example Freight', contactEmail: 'ops@example-freight.test', address: '1 Depot Rd' };

let db;
let inserted;
beforeEach(async () => {
  inserted = { users: [], sponsors: [], names: [] };
  db = await fakeDb({
    users: { ...USERS, sponsorless: { id: 4, name: 'No Org', email: 'no@org.example', username: 'sponsorless', role: 'sponsor', status: 'active', sponsor_id: null } },
    answers: [
      ['FROM about', () => [ABOUT]],
      ['SELECT id, full_name, contact_email, reason, status', () => []],
      ['FROM sponsors s LEFT JOIN sponsor_applications', () => []],
      ['FROM sponsors ORDER BY', () => []],   // usability: create user lists organizations
      ['INSERT INTO users', (sql, params) => { inserted.users.push(params); return { insertId: 42 }; }],
      ['INSERT INTO sponsors', (sql, params) => { inserted.sponsors.push(params); return { insertId: 8 }; }],
      ['UPDATE users SET name', (sql, params) => { inserted.names.push(params); return { affectedRows: 1 }; }],
    ],
  });
});
afterEach(() => vi.restoreAllMocks());

describe('homepages and logout', () => {
  test.each([
    ['driver1', 'signed in as a driver', ['Apply to join a sponsor'], ['/admin/']],
    ['sponsor1', 'signed in as a sponsor user', ['/profile'], ['/admin/create-user']],
    ['admin1', 'signed in as an admin', ['/admin/create-user', '/admin/create-sponsor'], ['Apply to join a sponsor']],
  ])('%s gets their own homepage with a logout button', async (username, says, shows, hides) => {
    const page = (await (await signIn(username)).get('/').expect(200)).text;

    expect(page).toContain(says);
    expect(page).toContain('action="/logout"');
    shows.forEach(text => expect(page).toContain(text));
    hides.forEach(text => expect(page).not.toContain(text));
  });

  test('logging out ends the session, and logging out signed out just returns to the login page', async () => {
    const agent = await signIn();
    await agent.post('/logout').type('form').send({ token: formToken(await agent.get('/profile')) }).expect(302);

    await agent.get('/').expect(302).expect('Location', '/login');
    await request(app).post('/logout').type('form').send({}).expect(302).expect('Location', '/login');
  });
});

describe('pages', () => {
  test.each(['/', '/profile', '/profile/password', '/sponsors', '/driver/programs', '/admin/create-user', '/admin/manage-users', '/reports/points'])(
    '%s sends a signed-out visitor to log in, without leaking the page',
    async (path) => {
      const res = await request(app).get(path).expect(302);
      expect(res.headers.location).toBe('/login');
      expect(res.text).not.toMatch(/<table|<form/i);
    },
  );

  test('a made-up session cookie does not get in, and the public pages stay public', async () => {
    await request(app).get('/profile').set('Cookie', 'connect.sid=s%3Aforged.sig').expect(302);
    for (const path of ['/login', '/forgot-password', '/about']) await request(app).get(path).expect(200);
  });

  test.each([
    ['driver1', '/admin/manage-users', 'This page is for administrator accounts.', 'You are signed in as a driver.'],
    ['driver1', '/reports/points', 'This page is for sponsor user and administrator accounts.', 'You are signed in as a driver.'],
    ['admin1', '/driver/programs', 'This page is for driver accounts.', 'You are signed in as a administrator.'],
    ['admin1', '/sponsors', 'Only drivers can apply to join a sponsor.', "You don't have access to this page"],
    ['sponsorless', '/reports/points', 'not linked to a sponsor organization', 'administrator can link it'],
  ])('%s on %s is refused with a full page saying why', async (username, path, why, who) => {
    const res = await (await signIn(username)).get(path).expect(403);

    expect(res.text).toContain(why);
    expect(res.text).toContain(who);
    expect(res.text).toMatch(/<html/i);
  });

  test('the refusal never echoes the request back into the page', async () => {
    const res = await (await signIn()).get('/admin/manage-users?note=<script>alert(1)</script>').expect(403);
    expect(res.text).not.toContain('<script>alert(1)</script>');
  });

  test('an allowed role is unaffected', async () => {
    await (await signIn('admin1')).get('/admin/create-user').expect(200);
    await (await signIn()).get('/sponsors').expect(200);
  });
});

describe('the API', () => {
  test.each([
    ['signed out', null, 401],
    ['a driver', 'driver1', 403],
    ['a sponsor', 'sponsor1', 403],
    ['an admin', 'admin1', 201],
  ])('creating a user or sponsor as %s answers %s, in JSON', async (_, username, status) => {
    const client = username ? await signIn(username) : request(app);
    const users = await client.post('/api/users').send(NEW_USER);
    const sponsors = await client.post('/api/sponsors').send(NEW_SPONSOR);

    expect([users.status, sponsors.status]).toEqual([status, status]);
    expect(users.headers['content-type']).toMatch(/json/);
    expect(users.headers.location).toBeUndefined();
    if (status !== 201) expect(JSON.stringify(users.body)).not.toMatch(/mallory/i);
    expect([inserted.users.length, inserted.sponsors.length]).toEqual(status === 201 ? [1, 1] : [0, 0]);
  });

  test('/api/about is public', async () => {
    expect([200, 404]).toContain((await request(app).get('/api/about')).status);
  });

  test('the profile endpoints act on the signed-in account only, ignoring any id sent', async () => {
    await request(app).get('/api/profile').expect(401);
    const agent = await signIn();
    expect((await agent.get('/api/profile').expect(200)).body.id).toBe(1);

    await agent.put('/api/profile').send({ id: 3, name: 'New Name', email: 'dee@example.com' }).expect(200);
    expect(inserted.names.map(p => p.at(-1))).toEqual([1]);
  });

  test('an update needs a name and email, and a signed-out one writes nothing', async () => {
    await (await signIn()).put('/api/profile').send({ name: '', email: '' }).expect(400);
    await request(app).put('/api/profile').send({ name: 'X', email: 'x@example.com' }).expect(401);
    expect(inserted.names).toEqual([]);
  });
});
