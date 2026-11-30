/* RC#1 applies parsed upload rows for an admin or a sponsor, the difference is the actor
 * admin: creates organizations, names the organization on every S and D row
 * sponsor: no O rows, an organization name is flagged and ignored (rule 2), rows load into its own
 * a bad row is reported and skipped; a row with a problem the spec says to ignore loads and is
 * flagged (rules 2, 3). Users are matched by email: an existing driver gets the points (rule 4),
 * and every membership is accepted on upload (rule 5)
*/
const db = require('../db');
const { createUser, DuplicateError } = require('../users/store');
const { listSponsors, createSponsor } = require('../sponsors/store');
const { issueSetupToken, linkLifetimeHours } = require('../auth/setup-tokens');
const { sendMail } = require('../mail/mailer');
const { setupMailNotice } = require('../mail/outcome');
const { adjustPoints } = require('../points/store');

// An O row carries only a name, but the sponsors table requires a unique
// contact email and an address. These placeholders mark what still needs to
// be filled in by the sponsor on their organization page.
function placeholderContact(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'organization';
  return { contactEmail: `bulk-${slug}-${Date.now().toString(36)}@placeholder.invalid`, address: 'Not provided (bulk upload)' };
}

// A username from the email's local part, made unique with a numeric suffix.
async function uniqueUsername(email) {
  const base = (email.split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'user').slice(0, 40);
  for (let n = 0; n < 1000; n++) {
    const candidate = n === 0 ? base : `${base}${n + 1}`;
    const rows = await db.query('SELECT id FROM users WHERE username = ?', [candidate]);
    if (!rows.length) return candidate;
  }
  throw new Error(`Could not find a free username for ${email}.`);
}

class BulkLoader {
  // actor: { id, role, sponsorId }  linkFor: rawToken -> absolute setup URL
  constructor({ actor, linkFor }) {
    this.actor = actor;
    this.linkFor = linkFor;
    this.organizations = new Map(); // lower-cased name -> { id, name }
    this.summary = { lines: 0, organizations: 0, sponsorUsers: 0, driverUsers: 0, driversUpdated: 0, pointChanges: 0, skipped: 0, flagged: 0, errors: 0 };
    this.results = [];
  }

  async start() {
    for (const sponsor of await listSponsors()) {
      const org = { id: sponsor.id, name: sponsor.name };
      this.organizations.set(sponsor.name.toLowerCase(), org);
      if (sponsor.id === this.actor.sponsorId) this.ownOrganization = org;
    }
  }

  // flags turn a success into 'flagged': it loaded, with something the uploader must know
  record(item, status, message, extra = {}, flags = []) {
    const flaggedStatus = flags.length && status !== 'error' ? 'flagged' : status;
    const result = {
      line: item.line, type: item.row ? item.row.type : (item.raw || '').split('|')[0].trim().toUpperCase() || '?',
      raw: item.raw, status: flaggedStatus, message: [message, ...flags].join(' '), ...extra,
    };
    this.results.push(result);
    if (flaggedStatus === 'error') this.summary.errors += 1;
    if (flaggedStatus === 'skipped') this.summary.skipped += 1;
    if (flaggedStatus === 'flagged') this.summary.flagged += 1;
    return result;
  }

  // Apply one parsed item. Never throws for a bad row; only for infrastructure failures.
  async apply(item) {
    this.summary.lines += 1;
    if (!item.ok) return this.record(item, 'error', item.error);
    const { row } = item;
    if (row.type === 'O') return this.organization(item);
    const flags = [];
    let organization;
    if (this.actor.role === 'admin') {
      if (!row.organization) return this.record(item, 'error', 'Missing organization name.');
      organization = this.organizations.get(row.organization.toLowerCase());
      if (!organization) {
        return this.record(item, 'error', `Organization "${row.organization}" does not exist and was not created earlier in this file.`);
      }
    } else {
      organization = this.ownOrganization;
      if (!organization) return this.record(item, 'error', 'Your account is not linked to an organization.');
      if (row.organization) flags.push(`Flagged: the organization "${row.organization}" was ignored, a sponsor's rows always load into ${organization.name}.`);
    }
    if (row.type === 'S') {
      if (row.points || row.reason) flags.push('Flagged: points were ignored, sponsor users do not hold points.');
      return this.sponsorUser(item, organization, flags);
    }
    return this.driverUser(item, organization, flags);
  }

  // the account already using this email, if any; deleted accounts have none
  async existingByEmail(email) {
    const rows = await db.query('SELECT id, username, role, sponsor_id FROM users WHERE email = ?', [email]);
    return rows[0] || null;
  }

  async organization(item) {
    const { row } = item;
    if (this.actor.role !== 'admin') return this.record(item, 'error', 'Only administrators can create organizations.');
    const key = row.organization.toLowerCase();
    if (this.organizations.has(key)) {
      return this.record(item, 'skipped', `Organization "${this.organizations.get(key).name}" already exists; rows below can still use it.`);
    }
    try {
      const created = await createSponsor({ name: row.organization, ...placeholderContact(row.organization), contactPhone: null });
      this.organizations.set(key, { id: created.id, name: created.name });
      this.summary.organizations += 1;
      return this.record(item, 'created', `Created organization "${created.name}". Its contact email and address are placeholders until a sponsor edits them.`);
    } catch (err) {
      if (err instanceof DuplicateError) return this.record(item, 'error', err.message);
      throw err;
    }
  }

  async account(row, role, organization) {
    const username = await uniqueUsername(row.email);
    const created = await createUser({
      name: `${row.firstName} ${row.lastName}`.trim(), email: row.email, username, role,
      // No usable password: the setup link is the only way in.
      password: null,
      sponsorId: role === 'sponsor' ? organization.id : null,
    });
    const rawToken = await issueSetupToken(created.id);
    const setupLink = this.linkFor(rawToken);
    const mail = await sendMail({
      to: created.email,
      subject: 'Set up your Good Driver Incentive Program account',
      text: [
        `Hello ${created.name},`, '',
        `An account has been created for you as a ${role} with ${organization.name}.`,
        'Choose your password using the link below:', '', setupLink, '',
        `The link works once and expires in ${linkLifetimeHours()} hours.`,
      ].join('\n'),
    });
    return { ...created, setupLink, mailKind: setupMailNotice(mail).kind };
  }

  // rule 3: created only if they don't exist yet
  async sponsorUser(item, organization, flags) {
    const existing = await this.existingByEmail(item.row.email);
    if (existing) {
      if (existing.role === 'sponsor' && existing.sponsor_id === organization.id) {
        return this.record(item, 'skipped', `Sponsor user ${existing.username} already exists in ${organization.name}.`, {}, flags);
      }
      return this.record(item, 'error', `${item.row.email} already belongs to another account, so no sponsor user was created.`);
    }
    try {
      const user = await this.account(item.row, 'sponsor', organization);
      this.summary.sponsorUsers += 1;
      return this.record(item, 'created', `Created sponsor user ${user.username} for ${organization.name}.`,
        { username: user.username, setupLink: user.setupLink, mailKind: user.mailKind }, flags);
    } catch (err) {
      if (err instanceof DuplicateError) return this.record(item, 'error', err.message);
      throw err;
    }
  }

  // rule 4: a new driver is created, an existing one gets the points; either way they join (rule 5)
  async driverUser(item, organization, flags) {
    const { row } = item;
    const existing = await this.existingByEmail(row.email);
    if (existing && existing.role !== 'driver') {
      return this.record(item, 'error', `${row.email} belongs to a ${existing.role} account, not a driver.`);
    }
    let user;
    let joined = true;
    if (existing) {
      user = { id: existing.id, username: existing.username };
      const result = await db.query(
        'INSERT INTO driver_sponsors (driver_id, sponsor_id) SELECT ?, ? FROM DUAL WHERE NOT EXISTS ' +
          '(SELECT 1 FROM driver_sponsors WHERE driver_id = ? AND sponsor_id = ?)',
        [user.id, organization.id, user.id, organization.id]
      );
      joined = result.affectedRows > 0;
      this.summary.driversUpdated += 1;
    } else {
      try {
        user = await this.account(row, 'driver', organization);
      } catch (err) {
        if (err instanceof DuplicateError) return this.record(item, 'error', err.message);
        throw err;
      }
      await db.query('INSERT INTO driver_sponsors (driver_id, sponsor_id) VALUES (?, ?)', [user.id, organization.id]);
      this.summary.driverUsers += 1;
    }
    const extra = existing ? { username: user.username } : { username: user.username, setupLink: user.setupLink, mailKind: user.mailKind };
    const done = existing
      ? `Driver ${user.username} ${joined ? `joined ${organization.name}` : `is already in ${organization.name}`}`
      : `Created driver ${user.username} in ${organization.name}`;
    const status = existing ? 'updated' : 'created';
    if (row.points === null) return this.record(item, existing && !joined ? 'skipped' : status, `${done}.`, extra, flags);

    // the shared adjustment writes the transaction row (date, sponsor, driver, points, reason), the balance and the alert
    try {
      const balance = await adjustPoints({ driverId: user.id, sponsorId: organization.id, userId: this.actor.id, amount: row.points, reason: row.reason });
      this.summary.pointChanges += 1;
      return this.record(item, status, `${done} with ${row.points > 0 ? '+' : ''}${row.points} points (balance ${balance}).`, extra, flags);
    } catch (err) {
      if (!err.status) throw err;
      return this.record(item, 'error', `${done}, but the points were not applied: ${err.message}`, extra);
    }
  }
}

module.exports = { BulkLoader, placeholderContact, uniqueUsername };
