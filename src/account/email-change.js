/* aa-38 a new email takes effect only once the link sent to it is opened
 * proves the person can read that inbox before resets and notices go there
 * one pending change per account, a new request spends the older link
*/
const { randomBytes } = require('crypto');
const db = require('../db');
const { hashToken } = require('../auth/setup-tokens');
const { sendMail } = require('../mail/mailer');
const { findUserById, DuplicateError } = require('../users/store');
const { notifyEmailChanged } = require('../auth/contact-notice');

const LINK_HOURS = 24;

async function emailTaken(email, userId) {
  return (await db.query('SELECT id FROM users WHERE email = ? AND id <> ?', [email, userId])).length > 0;
}

// sends the link to the new address, the account's email is unchanged until it's opened
async function requestEmailChange(user, newEmail, linkFor) {
  if (await emailTaken(newEmail, user.id)) throw new DuplicateError('A user with that email already exists.');
  const rawToken = randomBytes(32).toString('hex');
  await db.query('UPDATE email_changes SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [user.id]);
  await db.query(
    'INSERT INTO email_changes (user_id, new_email, token_hash, expires_at) VALUES (?, ?, ?, ?)',
    [user.id, newEmail, hashToken(rawToken), new Date(Date.now() + LINK_HOURS * 60 * 60 * 1000)]
  );
  await sendMail({
    to: newEmail,
    subject: 'Good Driver Incentive Program: confirm your new email address',
    text: [
      `Hi ${user.name || user.username},`,
      '',
      `Someone signed in as ${user.username} asked to change the account's email to this address.`,
      'Open this link to confirm it. Until then the account keeps its current address.',
      '',
      linkFor(rawToken),
      '',
      `The link works once and expires in ${LINK_HOURS} hours. If you did not ask for this, ignore this email.`,
    ].join('\n'),
  });
}

// the pending change for a link, or null when it's unknown, spent or expired
async function findEmailChange(rawToken) {
  if (typeof rawToken !== 'string' || !/^[0-9a-f]{64}$/.test(rawToken)) return null;
  const rows = await db.query(
    'SELECT id, user_id, new_email, expires_at, used_at FROM email_changes WHERE token_hash = ?',
    [hashToken(rawToken)]
  );
  const row = rows[0];
  if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) return null;
  return row;
}

/* spends the link, then moves the account to the new address
 * returns { email } on success, { reason } when it can't happen
 * the old address gets the aa-25 notice, as before
*/
async function confirmEmailChange(rawToken) {
  const change = await findEmailChange(rawToken);
  if (!change) return { reason: 'expired' };
  const spent = await db.query('UPDATE email_changes SET used_at = NOW() WHERE id = ? AND used_at IS NULL', [change.id]);
  if (!spent.affectedRows) return { reason: 'expired' };

  const previous = await findUserById(change.user_id);
  if (!previous) return { reason: 'expired' };
  if (await emailTaken(change.new_email, change.user_id)) return { reason: 'taken' };
  try {
    await db.query('UPDATE users SET email = ? WHERE id = ?', [change.new_email, change.user_id]);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return { reason: 'taken' };
    throw err;
  }
  await notifyEmailChanged(previous, { ...previous, email: change.new_email });
  return { email: change.new_email };
}

module.exports = { requestEmailChange, findEmailChange, confirmEmailChange, LINK_HOURS };
