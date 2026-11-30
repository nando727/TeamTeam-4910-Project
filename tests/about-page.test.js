// the About page and /api/about read team, product, version, release date and description from the database
import { readFileSync } from 'node:fs';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';
import { fakeDb, app } from './helpers/harness.js';

const ABOUT = {
  team_name: 'F26-Team13', product_name: 'Good Driver Incentive Program', app_version: '10.0',
  // mysql2 hands back a DATE as local midnight
  release_date: new Date(2026, 10, 29), description: 'Rewards for safe truck drivers.',
};

let about;
beforeEach(async () => {
  about = [ABOUT];
  await fakeDb({ answers: [['FROM about', () => about]] });
});
afterEach(() => vi.restoreAllMocks());

describe('the About page', () => {
  test('shows every field the spec asks for, signed out', async () => {
    const page = (await request(app).get('/about').expect(200)).text;

    expect(page).toContain('<dt>Team name</dt><dd>F26-Team13</dd>');
    expect(page).toContain('<dt>Product name</dt><dd>Good Driver Incentive Program</dd>');
    expect(page).toContain('<dt>App version</dt><dd>10.0</dd>');
    expect(page).toContain('<dd>November 29, 2026</dd>');
    expect(page).toContain('Rewards for safe truck drivers.');
  });

  test('says so when the row has not been added yet', async () => {
    about = [];
    expect((await request(app).get('/about')).text).toContain('About information has not been added yet.');
  });

  test('/api/about returns the same row, product name included', async () => {
    const res = await request(app).get('/api/about').expect(200);
    expect(res.body).toMatchObject({ product_name: 'Good Driver Incentive Program', app_version: '10.0' });
  });
});

describe('migration 031', () => {
  const sql = readFileSync(new URL('../db/migrations/031_about_sprint_10.sql', import.meta.url), 'utf8');

  test('adds the product name once and sets this sprint without ever moving the row backwards', () => {
    expect(sql).toMatch(/IF\(@has_product = 0,/);
    expect(sql).toContain("SET app_version = '10.0', release_date = '2026-11-29' WHERE release_date < '2026-11-29'");
  });
});
