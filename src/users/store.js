const db = require('../db');
const { hashPassword, verifyPassword, NO_PASSWORD } = require('../auth/password');
const { invalidateSetupTokens } = require('../auth/setup-tokens');
const { invalidateResetTokens } = require('../auth/password-reset');
const { recordPasswordUsed, recentPasswordHashes } = require('../auth/password-history');
const { recordEvent } = require('../audit/log');
const { notifyPasswordChanged, notifiesFor } = require('../auth/password-notice');
const { notifyEmailChanged, notifyDetailsChanged } = require('../auth/contact-notice');

// how a password was set, for the audit log; anything else is recorded as 'unknown'
const PASSWORD_CHANGE_METHODS = ['profile', 'admin-reset', 'reset-link', 'setup-link'];

const VALID_ROLES = ['driver', 'sponsor', 'admin'];
const USER_STATUSES = ['active', 'disabled', 'revoked'];

// Thrown when a unique value (email or username) is already taken, so both the
// JSON API and the server-rendered pages can map it to a 409 / form error.
class DuplicateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DuplicateError';
    this.status = 409;
  }
}

// aa-29, aa-79 the new password is the current one or a recent one
class SamePasswordError extends Error {
  constructor(message = 'You have used that password before. Choose one this account has not had recently.') {
    super(message);
    this.name = 'SamePasswordError';
  }
}

// Shared by POST /api/users and the admin "Create user" page. Hashes through
// the single shared helper and enforces unique email + username.
async function createUser({ name, email, username, password, role, sponsorId = null }) {
  const existing = await db.query('SELECT id FROM users WHERE email = ?', [email]);
  if (existing.length > 0) {
    throw new DuplicateError('A user with that email already exists.');
  }

  // password null: the account can only be claimed through a setup link.
  const passwordHash = password === null ? NO_PASSWORD : await hashPassword(password);

  try {
    // sponsor_id links a sponsor-role login to its organization; null otherwise.
    const result = await db.query(
      'INSERT INTO users (name, email, username, password_hash, role, sponsor_id) VALUES (?, ?, ?, ?, ?, ?)',
      [name, email, username, passwordHash, role, sponsorId || null]
    );
    // aa-79 an admin-chosen first password is remembered too, so it can't come back later
    // NO_PASSWORD is a placeholder, not a hash, so there's nothing to remember
    if (passwordHash !== NO_PASSWORD) {
      await recordPasswordUsed(result.insertId, passwordHash);
    }
    return { id: result.insertId, name, email, username, role, sponsorId: sponsorId || null };
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      throw new DuplicateError('A user with that username already exists.');
    }
    throw err;
  }
}

async function findUserById(id) {
  const rows = await db.query(
    'SELECT id, name, email, username, role, status, sponsor_id, phone FROM users WHERE id = ?',
    [id]
  );
  return rows[0] || null;
}

// Username + hash by id, for verifying the current password before a change.
async function findUserCredentials(id) {
  const rows = await db.query('SELECT id, username, password_hash FROM users WHERE id = ?', [id]);
  return rows[0] || null;
}

/* aa-29, aa-79 has this account had this password recently?
 * the current hash is read from users, not history, so accounts older than migration 021
 * are still refused their current password
 * NO_PASSWORD verifies against nothing, so a setup link is never refused
*/
async function matchesRecentPassword(id, password) {
  const account = await findUserCredentials(id);
  const hashes = account ? [account.password_hash] : [];
  for (const hash of await recentPasswordHashes(id)) {
    if (!hashes.includes(hash)) hashes.push(hash);
  }
  for (const hash of hashes) {
    if (await verifyPassword(password, hash)) return true;
  }
  return false;
}

// Replaces the stored hash. Every caller must run passwordProblems() first;
// this function only hashes and saves.
/* every password is written here, so these rules can't be forgotten by one of four routes
 * aa-23 a waiting setup link is spent BEFORE the new password is stored: a failed
 * void after the write would leave a live link to the new password
 * aa-55 audited with how (method) and who (changedBy); an unknown method is still recorded
*/
async function updateUserPassword(id, password, { method, changedBy = null } = {}) {
  // aa-29, aa-79 checked first, so a refused change leaves the account exactly as it was
  if (await matchesRecentPassword(id, password)) throw new SamePasswordError();
  const passwordHash = await hashPassword(password);
  await invalidateSetupTokens(id);
  // aa-27 and any reset link waiting in an inbox
  await invalidateResetTokens(id);
  const result = await db.query('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, id]);
  if (!result.affectedRows) return false;

  // after the password, so the log only claims what happened... not one transaction yet
  await recordPasswordChange(id, changedBy, method);

  // aa-79 after the audit row, so nothing here can cost the graded log
  await recordPasswordUsed(id, passwordHash);

  // aa-25 told only after the change is made and recorded; a dead mail server doesn't undo it
  if (notifiesFor(method)) {
    await notifyPasswordChanged(await findUserById(id), { method });
  }
  return true;
}

// aa-55 audits whose password changed, who changed it and how
// never the password or its hash
async function recordPasswordChange(userId, changedByUserId, method) {
  await recordEvent({
    type: 'password.changed',
    actorId: changedByUserId,
    subjectId: userId,
    detail: `method=${PASSWORD_CHANGE_METHODS.includes(method) ? method : 'unknown'}`,
  });
}

// Failed sign-ins for a username in the last 24 hours. Read-only: the audit
// log is never modified, not even after an admin resets the password.
async function countRecentFailedLogins(username) {
  const rows = await db.query(
    'SELECT COUNT(*) AS count FROM login_attempts WHERE username = ? AND success = 0 AND attempted_at > NOW() - INTERVAL 1 DAY',
    [username]
  );
  return Number((rows[0] && rows[0].count) || 0);
}

// Read-only list for the admin "Manage users" page (every account) and the
// "Admin accounts" page (role = 'admin').
async function listUsers({ role } = {}) {
  if (role === undefined) {
    return db.query('SELECT id, username, role, status FROM users ORDER BY username, id');
  }
  if (!VALID_ROLES.includes(role)) throw new Error(`Invalid user role: ${role}`);
  return db.query('SELECT id, username, role, status FROM users WHERE role = ? ORDER BY username, id', [role]);
}

// ---- Manage users: search, filters, paging (sprint 9) ----------------------
//
// The admin list used to be every account in one page, with no way to find
// one. These build the same list with a search box and three filters, and
// count it for paging. The two share one WHERE clause so the count and the
// page can never describe different sets of rows.
//
// LIKE treats % and _ as wildcards; escape them so typed text is literal.
function escapeLike(value) {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`);
}

// A driver belongs to an organization through driver_sponsors; a sponsor user
// belongs through users.sponsor_id. An account matches the sponsor filter if
// either is true, so one filter answers "who belongs to this organization?"
// for both kinds of account. Takes the sponsor id twice, in this order.
const BELONGS_TO_SPONSOR = `(
  u.sponsor_id = ? OR EXISTS (
    SELECT 1 FROM driver_sponsors ds WHERE ds.driver_id = u.id AND ds.sponsor_id = ?
  )
)`;

function userFilter({ search = null, role = null, status = null, sponsorId = null } = {}) {
  const conditions = [];
  const params = [];
  if (search) {
    // One box, three columns: whichever the administrator happens to know.
    conditions.push('(u.name LIKE ? OR u.username LIKE ? OR u.email LIKE ?)');
    const pattern = `%${escapeLike(search)}%`;
    params.push(pattern, pattern, pattern);
  }
  if (role && VALID_ROLES.includes(role)) { conditions.push('u.role = ?'); params.push(role); }
  // usability: deleted accounts are listed only when asked for
  if (status === 'deleted') conditions.push("u.status = 'deleted'");
  else {
    conditions.push("u.status <> 'deleted'");
    if (status && USER_STATUSES.includes(status)) { conditions.push('u.status = ?'); params.push(status); }
  }
  if (sponsorId) { conditions.push(BELONGS_TO_SPONSOR); params.push(sponsorId, sponsorId); }
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')} ` : '', params };
}

// One page of the filtered list. `limit` and `offset` are validated integers
// from the route, never user text, so they are inlined.
//
// The organization column is a subquery per row rather than a join, because a
// driver may belong to several and a join would repeat the account once per
// membership -- which would also make the count disagree with the page.
async function searchUsers(filters = {}, { limit = 25, offset = 0 } = {}) {
  const { where, params } = userFilter(filters);
  const paging = ` LIMIT ${Number.isInteger(limit) && limit > 0 ? limit : 25} OFFSET ${Number.isInteger(offset) && offset > 0 ? offset : 0}`;
  return db.query(
    'SELECT u.id, u.name, u.email, u.username, u.role, u.status, u.sponsor_id AS sponsorId, ' +
      'CASE WHEN u.role = \'sponsor\' THEN (SELECT s.name FROM sponsors s WHERE s.id = u.sponsor_id) ' +
      'ELSE (SELECT GROUP_CONCAT(s.name ORDER BY s.name SEPARATOR \', \') FROM driver_sponsors ds ' +
      'JOIN sponsors s ON s.id = ds.sponsor_id WHERE ds.driver_id = u.id) END AS sponsorNames ' +
      'FROM users u ' + where + 'ORDER BY u.username, u.id' + paging,
    params
  );
}

async function countUsers(filters = {}) {
  const { where, params } = userFilter(filters);
  const rows = await db.query('SELECT COUNT(*) AS total FROM users u ' + where, params);
  return Number((rows[0] && rows[0].total) || 0);
}

// ---- Changing a role (sprint 9) -------------------------------------------

// How many administrators could sign in right now. The last one cannot be
// demoted: an installation with no active admin has no way back in, because
// every page that could fix it is behind the admin guard.
async function countActiveAdmins() {
  const rows = await db.query("SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND status = 'active'");
  return Number((rows[0] && rows[0].total) || 0);
}

// What changing this account's role would remove, counted before anything is
// written, so the confirmation page can list it exactly rather than warn
// vaguely. Also counts what is kept, because "your purchases stay on record"
// is the half of this people most want to hear.
//
// Everything here is tied to the role the account is leaving: memberships and
// applications belong to a driver, the organization link belongs to a sponsor
// user. An admin has no role-specific rows of its own.
async function roleChangeImpact(id, newRole) {
  const user = await findUserById(id);
  if (!user || user.role === newRole) return null;

  const impact = { from: user.role, to: newRole, removes: [], keeps: [] };
  if (user.role === 'driver') {
    const [memberships] = await db.query(
      'SELECT COUNT(*) AS total, COALESCE(SUM(point_balance), 0) AS points FROM driver_sponsors WHERE driver_id = ?',
      [id]
    );
    const [applications] = await db.query('SELECT COUNT(*) AS total FROM sponsor_applications WHERE driver_id = ?', [id]);
    const [preferences] = await db.query('SELECT COUNT(*) AS total FROM driver_alert_preferences WHERE driver_id = ?', [id]);
    const [removalAlerts] = await db.query('SELECT COUNT(*) AS total FROM sponsor_removal_alerts WHERE driver_id = ?', [id]);
    const memberCount = Number(memberships.total);
    const points = Number(memberships.points);
    if (memberCount) {
      impact.removes.push({
        key: 'memberships', count: memberCount,
        text: `${memberCount} sponsorship${memberCount === 1 ? '' : 's'}, including ${points.toLocaleString('en-US')} point${points === 1 ? '' : 's'} held with ${memberCount === 1 ? 'that sponsor' : 'those sponsors'}`,
      });
    }
    if (Number(applications.total)) {
      impact.removes.push({ key: 'applications', count: Number(applications.total), text: `${applications.total} sponsor application${Number(applications.total) === 1 ? '' : 's'}, with their decisions and reasons` });
    }
    if (Number(preferences.total)) {
      impact.removes.push({ key: 'preferences', count: Number(preferences.total), text: 'their point-alert preference' });
    }
    if (Number(removalAlerts.total)) {
      impact.removes.push({ key: 'removalAlerts', count: Number(removalAlerts.total), text: `${removalAlerts.total} sponsor-removal alert${Number(removalAlerts.total) === 1 ? '' : 's'}` });
    }
    const [transactions] = await db.query('SELECT COUNT(*) AS total FROM point_transactions WHERE driver_id = ?', [id]);
    const [purchases] = await db.query('SELECT COUNT(*) AS total FROM purchases WHERE driver_id = ?', [id]);
    if (Number(transactions.total)) impact.keeps.push(`${transactions.total} point change${Number(transactions.total) === 1 ? '' : 's'} in the point history`);
    if (Number(purchases.total)) impact.keeps.push(`${purchases.total} purchase${Number(purchases.total) === 1 ? '' : 's'} in the sales, fee, and invoice reports`);
  }
  if (user.role === 'sponsor' && user.sponsor_id) {
    const [sponsor] = await db.query('SELECT name FROM sponsors WHERE id = ?', [user.sponsor_id]);
    impact.removes.push({ key: 'sponsorLink', count: 1, text: `their link to ${sponsor ? sponsor.name : 'their organization'}, so they will no longer act for it` });
  }
  impact.keeps.push('the account itself, its username, email, and password');
  return impact;
}

// Changes the role and clears away what belonged to the old one, all or
// nothing. The rows deleted here are the ones roleChangeImpact counted, so
// the confirmation page and the database can never disagree about what went.
//
// Point history and purchases are deliberately left alone: they are the
// financial record the sales, fee, and invoice reports are built on, and a
// role change is not a reason to rewrite what a sponsor was billed for.
//
// The row is locked and the role re-read inside the transaction, so two
// administrators changing the same account at once cannot both act on a role
// that has already changed.
// usability: a sponsor user always gets an organization, no other role keeps one
async function changeUserRole(id, newRole, { sponsorId = null } = {}) {
  if (!VALID_ROLES.includes(newRole)) throw new Error(`Invalid user role: ${newRole}`);
  if (newRole === 'sponsor' && !sponsorId) throw new Error('A sponsor user needs an organization.');
  const conn = await db.pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute('SELECT id, role FROM users WHERE id = ? FOR UPDATE', [id]);
    if (!rows.length) {
      await conn.rollback();
      return { changed: false, reason: 'missing' };
    }
    const from = rows[0].role;
    if (from === newRole) {
      await conn.rollback();
      return { changed: false, reason: 'same', from };
    }

    const removed = {};
    if (from === 'driver') {
      const [memberships] = await conn.execute('DELETE FROM driver_sponsors WHERE driver_id = ?', [id]);
      const [applications] = await conn.execute('DELETE FROM sponsor_applications WHERE driver_id = ?', [id]);
      const [preferences] = await conn.execute('DELETE FROM driver_alert_preferences WHERE driver_id = ?', [id]);
      const [removalAlerts] = await conn.execute('DELETE FROM sponsor_removal_alerts WHERE driver_id = ?', [id]);
      removed.memberships = memberships.affectedRows;
      removed.applications = applications.affectedRows;
      removed.preferences = preferences.affectedRows;
      removed.removalAlerts = removalAlerts.affectedRows;
    }
    // A sponsor user's organization link goes whichever role they move to; an
    // account that is not a sponsor user must not keep acting for one.
    if (from === 'sponsor') {
      const [unlinked] = await conn.execute('UPDATE users SET sponsor_id = NULL WHERE id = ?', [id]);
      removed.sponsorLink = unlinked.affectedRows;
    }
    // a driver's sponsor_id is the last sponsor that approved them, so it goes too
    await conn.execute('UPDATE users SET role = ?, sponsor_id = ? WHERE id = ?', [newRole, newRole === 'sponsor' ? sponsorId : null, id]);
    await conn.commit();
    return { changed: true, from, to: newRole, removed };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/* usability: deleting closes an account for good but keeps its row, so audit rows,
 * point history and sales still name it, and the username is never reused
*/
async function deleteImpact(id) {
  const [memberships] = await db.query(
    'SELECT COUNT(*) AS total, COALESCE(SUM(point_balance), 0) AS points FROM driver_sponsors WHERE driver_id = ?', [id]);
  const [pending] = await db.query("SELECT COUNT(*) AS total FROM sponsor_applications WHERE driver_id = ? AND status = 'pending'", [id]);
  return { memberships: Number(memberships.total), points: Number(memberships.points), pending: Number(pending.total) };
}

async function deleteAccount(id) {
  const conn = await db.pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute('SELECT id, status FROM users WHERE id = ? FOR UPDATE', [id]);
    if (!rows.length || rows[0].status === 'deleted') {
      await conn.rollback();
      return false;
    }
    await conn.execute('DELETE FROM driver_sponsors WHERE driver_id = ?', [id]);
    await conn.execute("DELETE FROM sponsor_applications WHERE driver_id = ? AND status = 'pending'", [id]);
    await conn.execute('UPDATE setup_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [id]);
    await conn.execute('UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [id]);
    await conn.execute('UPDATE email_changes SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [id]);
    await conn.execute(
      "UPDATE users SET status = 'deleted', password_hash = ?, email = NULL, phone = NULL, sponsor_id = NULL, sessions_valid_from = NOW(3) WHERE id = ?",
      [NO_PASSWORD, id]
    );
    await conn.commit();
    return true;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// usability: false when the account isn't a sponsor user
async function setSponsorOrganization(id, sponsorId) {
  const result = await db.query("UPDATE users SET sponsor_id = ? WHERE id = ? AND role = 'sponsor'", [sponsorId, id]);
  return result.affectedRows > 0;
}

// Sets an account's status; returns true when a row was updated.
async function updateUserStatus(id, status) {
  if (!USER_STATUSES.includes(status)) throw new Error(`Invalid user status: ${status}`);
  const result = await db.query('UPDATE users SET status = ? WHERE id = ?', [status, id]);
  return result.affectedRows > 0;
}

// Updates the editable profile fields and returns the fresh row.
// aa-36 phone left undefined keeps the stored one, a sponsor's driver edit has none
async function updateUserContact(id, { name, email, phone }) {
  const current = await findUserById(id);
  if (!current) return null;
  const newPhone = phone === undefined ? (current.phone ?? null) : (phone || null);

  // Only a changed email is checked, so an account keeps working even if an
  // older row already shares its address.
  if (email !== current.email) {
    const taken = await db.query('SELECT id FROM users WHERE email = ? AND id <> ?', [email, id]);
    if (taken.length > 0) {
      throw new DuplicateError('A user with that email already exists.');
    }
  }

  try {
    await db.query('UPDATE users SET name = ?, email = ?, phone = ? WHERE id = ?', [name, email, newPhone, id]);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      throw new DuplicateError('A user with that email already exists.');
    }
    throw err;
  }

  const updated = await findUserById(id);

  // aa-37 the old address hears about a new one, so mail can't be rerouted in silence
  await notifyEmailChanged(current, updated);
  await notifyDetailsChanged(current, updated);
  return updated;
}

// aa-13 ends every session at once: sessions issued before this cutoff are refused
// returns the cutoff in epoch ms, read in the database's own zone
async function revokeSessions(id) {
  // NOW(3): whole seconds are too coarse against a sign-in in the same second
  await db.query('UPDATE users SET sessions_valid_from = NOW(3) WHERE id = ?', [id]);
  const rows = await db.query(
    'SELECT UNIX_TIMESTAMP(sessions_valid_from) * 1000 AS cutoff_ms FROM users WHERE id = ?',
    [id]
  );
  return rows[0] ? Number(rows[0].cutoff_ms) : null;
}

// compared in MySQL: read into Node the DATETIME lands in the machine's zone, hours off
// a session with no issue time maps to 1970, so any cutoff refuses it
async function sessionsRevokedSince(id, issuedAtMs) {
  const rows = await db.query(
    'SELECT sessions_valid_from > FROM_UNIXTIME(? / 1000) AS revoked FROM users WHERE id = ?',
    [issuedAtMs, id]
  );
  return Boolean(rows[0] && rows[0].revoked);
}

module.exports = {
  VALID_ROLES, USER_STATUSES, DuplicateError, SamePasswordError,
  createUser, findUserById, findUserCredentials, updateUserContact, updateUserPassword,
  matchesRecentPassword,
  PASSWORD_CHANGE_METHODS,
  listUsers, updateUserStatus, countRecentFailedLogins,
  revokeSessions, sessionsRevokedSince,
  searchUsers, countUsers, countActiveAdmins, roleChangeImpact, changeUserRole, setSponsorOrganization,
  deleteImpact, deleteAccount,
};
