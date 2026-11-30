// Sprint one: select a sponsor, enter information, review, and submit.
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, afterEach, test, expect, vi } from 'vitest';
import request from 'supertest';

// The application uses CommonJS, so load the same modules it uses.
const require = createRequire(import.meta.url);
const db = require('../src/db');
const { app } = require('../src/app');
const { hashPassword } = require('../src/auth/password');

const details = {
  fullName: 'Alex Driver',
  contactEmail: 'alex@example.com',
  reason: 'I drive safely.',
};
const sponsors = [
  { id: 7, name: 'Safe Driving' },
  { id: 8, name: 'Second Sponsor' },
];
let passwordHash;
let savedApplication;
let applications;
let members;

beforeAll(async () => {
  passwordHash = await hashPassword('Password1!');
});

// Fake database responses let tests run without a MySQL server.
// Reset them before each test so tests do not affect one another.
beforeEach(() => {
  savedApplication = null;
  applications = [];
  members = [];
  vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
    // Story 22214: every sign-in now checks the lockout first. No failures here.
    if (sql.includes('latest_failure')) return [{ failures: 0, latest_failure: null }];

    if (sql.includes('FROM users')) {
      return [{ id: params[0] === 'otherDriver' ? 2 : 1, username: params[0], role: 'driver', status: 'active', password_hash: passwordHash }];
    }
    if (sql.startsWith('INSERT INTO login_attempts')) return {};
    if (sql.startsWith('SELECT s.id')) {
      return sponsors.map(sponsor => {
        const application = applications.find(a => a.driver_id === params[0] && a.sponsor_id === sponsor.id);
        return { ...sponsor, application_id: application?.id,
          application_status: application?.status, rejection_reason: application?.rejection_reason,
          is_member: members.some(m => m.driver_id === params[0] && m.sponsor_id === sponsor.id) ? 1 : 0 };
      });
    }
    if (sql.startsWith('SELECT id, name FROM sponsors')) {
      return sponsors.filter(sponsor => sponsor.id === params[0]);
    }
    if (sql.startsWith('INSERT INTO sponsor_applications')) {
      savedApplication = params;
      applications.push({ id: 1, driver_id: params[0], sponsor_id: params[1], status: 'pending' });
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
});

afterEach(() => vi.restoreAllMocks());

// An agent keeps login cookies, like a browser.
async function login(username = 'driver') {
  const agent = request.agent(app);
  await agent.post('/login').type('form')
    .send({ username, password: 'Password1!' }).expect(302);
  return agent;
}

// Read the hidden form values that a browser would send automatically.
function hiddenValue(page, name) {
  return page.text.match(new RegExp(`name="${name}" value="([^"]+)"`))[1];
}

async function reviewApplication(agent, values = details) {
  const form = await agent.get('/sponsors/8/apply').expect(200);
  const token = hiddenValue(form, 'token');
  await agent.post('/sponsors/8/review').type('form')
    .send({ token, ...values }).expect(303);
  const page = await agent.get('/sponsors/8/review').expect(200);
  return { page, token, reviewId: hiddenValue(page, 'reviewId') };
}

test('drivers must log in before applying', async () => {
  await request(app).get('/sponsors').expect(302).expect('Location', '/login');
});

test('driver can select a sponsor from the list', async () => {
  const agent = await login();
  const page = await agent.get('/sponsors').expect(200);
  expect(page.text).toContain('href="/sponsors/7/apply"');
  expect(page.text).toContain('href="/sponsors/8/apply"');
  const form = await agent.get('/sponsors/8/apply').expect(200);
  expect(form.text).toContain('Apply to Second Sponsor');
});

test('application requires a name, email, and reason', async () => {
  const agent = await login();
  const form = await agent.get('/sponsors/8/apply');
  const token = hiddenValue(form, 'token');
  for (const field of ['fullName', 'contactEmail', 'reason']) {
    await agent.post('/sponsors/8/review').type('form')
      .send({ token, ...details, [field]: '' }).expect(400);
  }
  expect(savedApplication).toBeNull();
});

test('review displays the sponsor and entered information without submitting', async () => {
  const agent = await login();
  const { page } = await reviewApplication(agent);
  expect(page.text).toContain('Second Sponsor');
  for (const value of Object.values(details)) expect(page.text).toContain(value);
  expect(savedApplication).toBeNull();
});

test('driver can return to the form and edit before submitting', async () => {
  const agent = await login();
  await reviewApplication(agent);
  const form = await agent.get('/sponsors/8/apply').expect(200);
  expect(form.text).toContain(details.reason);
  const { page } = await reviewApplication(agent, { ...details, reason: 'Updated reason' });
  expect(page.text).toContain('Updated reason');
  expect(savedApplication).toBeNull();
});

test('submission saves the reviewed information for the selected sponsor', async () => {
  const agent = await login();
  const { token, reviewId } = await reviewApplication(agent);
  await agent.post('/sponsors/8/apply').type('form')
    .send({ token, reviewId }).expect(303).expect('Location', '/sponsors');
  expect(savedApplication).toEqual([1, 8, details.fullName, details.contactEmail, details.reason]);
  const page = await agent.get('/sponsors');
  expect(page.text).toContain('Your application to Second Sponsor was submitted.');
  expect(page.text).toContain('Application #1 received.');
  expect(page.text).toContain('Your application is waiting for a sponsor decision.');
  const refreshed = await agent.get('/sponsors').expect(200);
  expect(refreshed.text).toContain('Application #1 received.');
  expect(refreshed.text).not.toContain('Your application to Second Sponsor was submitted.');
});

test('driver must review the application before submitting', async () => {
  const agent = await login();
  const form = await agent.get('/sponsors/8/apply');
  const token = hiddenValue(form, 'token');
  await agent.post('/sponsors/8/apply').type('form').send({ token, ...details }).expect(400);
  expect(savedApplication).toBeNull();
});

test('failed submission does not display a receipt or success message', async () => {
  const agent = await login();
  const { token, reviewId } = await reviewApplication(agent);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.query.mockResolvedValueOnce([sponsors[1]]).mockRejectedValueOnce(new Error('Database unavailable'));
  await agent.post('/sponsors/8/apply').type('form').send({ token, reviewId }).expect(500);
  const page = await agent.get('/sponsors').expect(200);
  expect(page.text).not.toContain('was submitted.');
  expect(page.text).not.toContain('received.');
});

test('driver sees a pending application change to approved when the page is refreshed', async () => {
  applications.push({ id: 1, driver_id: 1, sponsor_id: 8, status: 'pending' });
  const agent = await login();
  expect((await agent.get('/')).text).toContain('View application status');
  const pending = await agent.get('/sponsors').expect(200);
  expect(pending.text).toContain('Your application is waiting for a sponsor decision.');
  applications[0].status = 'approved';
  const approved = await agent.get('/sponsors').expect(200);
  expect(approved.text).toContain('Your application was approved.');
  expect(approved.text).toContain('You can participate');
  expect(approved.text).not.toContain('href="/sponsors/8/apply"');
});

test('rejected application displays the sponsor reason as text', async () => {
  applications.push({ id: 1, driver_id: 1, sponsor_id: 8, status: 'rejected',
    rejection_reason: 'Not eligible for <this> program.' });
  const agent = await login();
  const page = await agent.get('/sponsors').expect(200);
  expect(page.text).toContain('Your application was rejected.');
  expect(page.text).toContain('Not eligible for &lt;this&gt; program.');
  expect(page.text).not.toContain('href="/sponsors/8/apply"');
});

test('rejected application without a reason explains that none was provided', async () => {
  applications.push({ id: 1, driver_id: 1, sponsor_id: 8, status: 'rejected', rejection_reason: null });
  const agent = await login();
  expect((await agent.get('/sponsors')).text).toContain('No reason was provided by the sponsor.');
});

test('drivers only see their own application decisions', async () => {
  applications.push({ id: 1, driver_id: 1, sponsor_id: 8, status: 'rejected', rejection_reason: 'Private decision' });
  const otherDriver = await login('otherDriver');
  const page = await otherDriver.get('/sponsors?driver_id=1').expect(200);
  expect(page.text).not.toContain('Private decision');
  expect(page.text).toContain('href="/sponsors/8/apply"');
  const query = db.query.mock.calls.find(([sql]) => sql.startsWith('SELECT s.id'));
  expect(query[0]).toContain('a.driver_id = ?');
  expect(query[1]).toEqual([2, 2]);
});

// usability an admin can add a driver to a sponsor with no application
test('a sponsor an admin added the driver to shows as a membership, not an invitation to apply', async () => {
  members = [{ driver_id: 1, sponsor_id: 8 }];
  const page = await (await login()).get('/sponsors').expect(200);

  expect(page.text).toContain("You are a member of this sponsor's incentive program.");
  expect(page.text).not.toContain('href="/sponsors/8/apply"');
  expect(page.text).toContain('href="/sponsors/7/apply"');
  const query = db.query.mock.calls.find(([sql]) => sql.startsWith('SELECT s.id'));
  expect(query[1]).toEqual([1, 1]);
});

test('a sponsor the driver is not in still offers the application', async () => {
  const page = await (await login()).get('/sponsors').expect(200);

  expect(page.text).not.toContain('You are a member');
  expect(page.text).toContain('href="/sponsors/8/apply"');
});
