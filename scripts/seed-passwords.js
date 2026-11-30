// demo account passwords come from .env, never from the repo; one per role
const { passwordProblems } = require('../src/auth/password-policy');

const VARIABLES = { admin: 'SEED_ADMIN_PASSWORD', sponsor: 'SEED_SPONSOR_PASSWORD', driver: 'SEED_DRIVER_PASSWORD' };

function seedPassword(role, env = process.env) {
  const name = VARIABLES[role];
  if (!name) throw new Error(`No seed password variable for role "${role}".`);
  const password = env[name];
  if (!password) throw new Error(`Set ${name} in .env before seeding. No built-in password is used.`);
  const problems = passwordProblems(password);
  if (problems.length) throw new Error(`${name} does not meet the password rules: ${problems.join(' ')}`);
  return password;
}

module.exports = { seedPassword, VARIABLES };
