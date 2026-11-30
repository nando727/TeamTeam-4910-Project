const db = require('../db');

// Sponsor-scoped account data access. Every function takes the sponsor's own
// id (taken from the session, never from the request) so a sponsor can only
// see or touch accounts that belong to their organization.

// LIKE treats % and _ as wildcards; escape them so typed text is literal.
function escapeLike(value) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

// A driver belongs to an organization through driver_sponsors; a sponsor user
// belongs through users.sponsor_id. Takes two sponsor-id params (in this order).
const MEMBER_OF_ORG = `(
  (u.role = 'sponsor' AND u.sponsor_id = ?) OR
  (u.role = 'driver' AND EXISTS (
    SELECT 1 FROM driver_sponsors ds WHERE ds.driver_id = u.id AND ds.sponsor_id = ?
  ))
)`;

// SF-21: name and balance range filters, combined with AND.
//
// Sprint 9: the balance is the driver's point balance *with this sponsor*,
// from their membership row, rather than the users.balance column this query
// used to read. That column is not in db/schema.sql or in any migration, so a
// database built from this repository does not have it and this page could
// only fail; where it does exist it is a single number per driver, which
// cannot be right once a driver can belong to several sponsors. Points are
// held per membership, and driver_sponsors.point_balance is the balance every
// other part of the app reads and writes -- the point adjustment form, the
// catalog purchase, and the reports.
async function listDriversForSponsor(sponsorId, { name = null, minBalance = null, maxBalance = null, status = null } = {}) {  const params = [sponsorId];
  const conditions = ['ds.sponsor_id = ?'];

  if (name) {
    conditions.push('u.name LIKE ?');
    params.push(`%${escapeLike(name)}%`);
  }
  if (minBalance !== null) {
    conditions.push('ds.point_balance >= ?');
    params.push(minBalance);
  }
  if (maxBalance !== null) {
    conditions.push('ds.point_balance <= ?');
    params.push(maxBalance);
  }
  if (status) {
    conditions.push('u.status = ?');
    params.push(status);
  }

  return db.query(
    `SELECT u.id, u.name, u.email, u.username, u.status, ds.point_balance AS balance
     FROM users u
     JOIN driver_sponsors ds ON ds.driver_id = u.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY u.name, u.username, u.id`,
    params
  );
}

async function listSponsorAccounts(sponsorId) {
  return db.query(
    `SELECT id, name, email, username, status
     FROM users
     WHERE role = 'sponsor' AND sponsor_id = ?
     ORDER BY name`,
    [sponsorId]
  );
}

// Returns the account only if it is a driver or sponsor user in this
// organization; null otherwise (wrong org, admin, nonexistent).
async function findOrgMember(sponsorId, userId) {
  const rows = await db.query(
    `SELECT u.id, u.name, u.email, u.username, u.role, u.status
     FROM users u
     WHERE u.id = ? AND ${MEMBER_OF_ORG}`,
    [userId, sponsorId, sponsorId]
  );
  return rows[0] || null;
}

module.exports = { listDriversForSponsor, listSponsorAccounts, findOrgMember };
