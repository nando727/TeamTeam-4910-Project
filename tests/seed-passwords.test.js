// INF-05 the seed scripts take demo passwords from .env, never from the repo
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { describe, test, expect } from 'vitest';

const require = createRequire(import.meta.url);
const { seedPassword } = require('../scripts/seed-passwords');

describe('seedPassword', () => {
  test('returns the role\'s password from the environment', () => {
    expect(seedPassword('admin', { SEED_ADMIN_PASSWORD: 'Strong1!pass' })).toBe('Strong1!pass');
  });

  test.each([
    ['missing', {}, 'Set SEED_DRIVER_PASSWORD in .env before seeding'],
    ['blank', { SEED_DRIVER_PASSWORD: '' }, 'Set SEED_DRIVER_PASSWORD in .env before seeding'],
    ['weak', { SEED_DRIVER_PASSWORD: 'short' }, 'SEED_DRIVER_PASSWORD does not meet the password rules'],
  ])('a %s password stops the seed with the variable named', (_, env, message) => {
    expect(() => seedPassword('driver', env)).toThrow(message);
  });

  test('an unknown role is refused', () => {
    expect(() => seedPassword('owner', {})).toThrow('No seed password variable');
  });
});

describe('the repo', () => {
  test('no seed script carries a password or prints one', () => {
    for (const file of ['seed.js', 'seed-points.js', 'seed-sales.js']) {
      const source = readFileSync(new URL(`../scripts/${file}`, import.meta.url), 'utf8');
      expect(source).not.toMatch(/password:\s*'/);
      expect(source).not.toMatch(/\$\{[^}]*password\}/i);
      expect(source).toContain("seedPassword(");
    }
  });
});
