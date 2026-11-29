// inf-07 the startup database check and inf-09 the error log line.
import { createRequire } from 'node:module';
import { afterEach, describe, test, expect, vi } from 'vitest';
import request from 'supertest';

const require = createRequire(import.meta.url);
const db = require('../src/db');
const { checkDatabase } = require('../src/startup-check');
const { logError, safePath } = require('../src/error-log');

const saved = { DB_NAME: process.env.DB_NAME, DB_USER: process.env.DB_USER, DB_PASSWORD: process.env.DB_PASSWORD };
const fakeLog = () => ({ lines: [], log(m) { this.lines.push(m); }, error(m) { this.lines.push(m); } });

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});

describe('startup database check', () => {
  test('logs OK when the database answers', async () => {
    Object.assign(process.env, { DB_NAME: 'Team13_DB', DB_USER: 'Team13', DB_PASSWORD: 'hunter2' });
    vi.spyOn(db, 'query').mockResolvedValue([{ 1: 1 }]);
    const log = fakeLog();
    expect(await checkDatabase({ log })).toBe(true);
    expect(log.lines).toEqual(['[startup] database check OK']);
    expect(db.query).toHaveBeenCalledWith('SELECT 1');
  });

  test('names missing settings without querying, and never prints a value', async () => {
    Object.assign(process.env, { DB_PASSWORD: 'hunter2' });
    delete process.env.DB_NAME; delete process.env.DB_USER;
    vi.spyOn(db, 'query');
    const log = fakeLog();
    expect(await checkDatabase({ log })).toBe(false);
    expect(log.lines[0]).toContain('[startup] database check FAILED: DB_NAME, DB_USER are not set.');
    expect(db.query).not.toHaveBeenCalled();
    expect(log.lines.join(' ')).not.toContain('hunter2');
  });

  test('retries, then says it failed with only the error code, and returns instead of throwing', async () => {
    Object.assign(process.env, { DB_NAME: 'Team13_DB', DB_USER: 'Team13', DB_PASSWORD: 'hunter2' });
    const err = Object.assign(new Error("Access denied for user 'Team13'@'10.0.0.1' (using password: YES) hunter2"), { code: 'ER_ACCESS_DENIED_ERROR' });
    vi.spyOn(db, 'query').mockRejectedValue(err);
    const log = fakeLog();
    expect(await checkDatabase({ log, delayMs: 1 })).toBe(false);
    expect(db.query).toHaveBeenCalledTimes(3);
    expect(log.lines).toContain('[startup] database check attempt 3 of 3 failed: ER_ACCESS_DENIED_ERROR');
    expect(log.lines.at(-1)).toContain('cannot reach the database, and /health answers 503');
    expect(log.lines.join(' ')).not.toMatch(/hunter2|Access denied/);
  });

  test('a database that never answers is given up on', async () => {
    Object.assign(process.env, { DB_NAME: 'Team13_DB', DB_USER: 'Team13' });
    vi.spyOn(db, 'query').mockReturnValue(new Promise(() => {}));
    const log = fakeLog();
    expect(await checkDatabase({ log, attempts: 1, timeoutMs: 20 })).toBe(false);
    expect(log.lines[0]).toBe('[startup] database check attempt 1 of 1 failed: TIMEOUT');
  });

  test('the server runs it after it starts listening, so a failure never stops the app', () => {
    const server = require('node:fs').readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    expect(server).toMatch(/app\.listen\([\s\S]*checkDatabase\(\);[\s\S]*\}\);/);
    expect(server).not.toContain('process.exit');
  });
});

describe('error log', () => {
  test('one tagged line with time, method, path, status, and user, then the stack', () => {
    const log = fakeLog();
    logError(new Error('boom'), { method: 'GET', path: '/reports/fees', session: { user: { id: 3 } } }, log);
    expect(log.lines[0]).toMatch(/^\[error\] \d{4}-\d{2}-\d{2}T[\d:.]+Z GET \/reports\/fees 500 user=3\nError: boom\n/);
  });

  test('tokens in the path are masked and the query string is dropped', () => {
    expect(safePath({ path: '/setup/c70087104b9df6c0e1ed7e091b4d5de0a603a6fe' })).toBe('/setup/[redacted]');
    expect(safePath({ originalUrl: '/reset-password/AbC_def-1234567890xyzQ?password=hunter2' })).toBe('/reset-password/[redacted]');
  });

  test('the app uses it for unhandled errors, with no body, headers, or cookies', async () => {
    vi.spyOn(db, 'query').mockRejectedValue(new Error('database fell over'));
    const lines = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => lines.push(args.join(' ')));
    const { app } = require('../src/app');
    await request(app).get('/about').set('Cookie', 'connect.sid=secret-cookie').expect(500);
    const line = lines.find(l => l.startsWith('[error]'));
    expect(line).toMatch(/^\[error\] \S+ GET \/about 500 user=-\nError: database fell over/);
    expect(lines.join(' ')).not.toContain('secret-cookie');
  });
});
