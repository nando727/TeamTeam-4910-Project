const express = require('express');
const { rememberAndRedirect } = require('../auth/return-to');
const {
  DuplicateError, SamePasswordError, findUserById, findUserCredentials, updateUserContact,
  updateUserPassword, revokeSessions,
} = require('../users/store');
const { getAbout } = require('../about/store');
const { formToken, requireFormToken } = require('../auth/form-token');
const { verifyPassword } = require('../auth/password');
const { findEvents, countEvents } = require('../audit/log');
const { formatStamp } = require('../reports/helpers');
const {
  requestEmailChange, findEmailChange, confirmEmailChange, findPendingEmailChange, cancelEmailChange,
} = require('./email-change');
const {
  PUBLIC_RULES, MAX_PASSWORD_LENGTH, PASSWORD_HISTORY_LIMIT, passwordProblems,
} = require('../auth/password-policy');
const router = express.Router();

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_PHONE = 32; // aa-36 the column's width, the format check is AA-43

// ---- About (public) -------------------------------------------------------

// mysql2 returns DATE columns as local-midnight Date objects.
function formatDate(value) {
  if (value instanceof Date) {
    return value.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  }
  return value == null ? '' : String(value);
}

router.get('/about', async (req, res, next) => {
  try {
    const about = await getAbout();
    res.render('about', {
      about,
      releaseDate: about ? formatDate(about.release_date) : '',
      user: req.session.user || null,
    });
  } catch (err) { next(err); }
});

// ---- Profile (logged-in user) ---------------------------------------------

function requireLogin(req, res, next) {
  if (!req.session.user) return rememberAndRedirect(req, res);
  next();
}

function renderProfile(req, res, profile, { editing = false, values = null, error = null, success = null, status = 200, pending = null } = {}) {
  return res.status(status).render('profile', {
    profile,
    editing,
    pending,
    formatStamp,
    values: values || { name: profile.name || '', email: profile.email || '', phone: profile.phone || '' },
    error,
    success,
    token: formToken(req),
  });
}

async function loadProfile(req, res, next) {
  try {
    const profile = await findUserById(req.session.user.id);
    if (!profile) return res.status(404).send('Your account could not be found.');
    req.profile = profile;
    next();
  } catch (err) { next(err); }
}

router.get('/profile', requireLogin, loadProfile, async (req, res, next) => {
  try {
    renderProfile(req, res, req.profile, { pending: await findPendingEmailChange(req.profile.id) });
  } catch (err) { next(err); }
});

const confirmLink = req => raw => `${req.protocol}://${req.get('host')}/profile/email/confirm/${raw}`;

// aa-39 a fresh link to the waiting address, the old one stops working
router.post('/profile/email/resend', requireLogin, requireFormToken, loadProfile, async (req, res, next) => {
  try {
    const pending = await findPendingEmailChange(req.profile.id);
    if (!pending) return renderProfile(req, res, req.profile, { error: 'There is no email change waiting to be confirmed.', status: 409 });
    await requestEmailChange(req.profile, pending.email, confirmLink(req));
    renderProfile(req, res, req.profile, {
      pending: await findPendingEmailChange(req.profile.id),
      success: `We sent a new confirmation link to ${pending.email}. Earlier links no longer work.`,
    });
  } catch (err) {
    if (err instanceof DuplicateError) return renderProfile(req, res, req.profile, { error: err.message, status: 409 });
    next(err);
  }
});

router.post('/profile/email/cancel', requireLogin, requireFormToken, loadProfile, async (req, res, next) => {
  try {
    const cancelled = await cancelEmailChange(req.profile.id);
    renderProfile(req, res, req.profile, cancelled
      ? { success: `The email change was cancelled. Your email stays ${req.profile.email}.` }
      : { error: 'There is no email change waiting to be confirmed.', status: 409 });
  } catch (err) { next(err); }
});

/* aa-76 what an administrator changed on your own account, newest first
 * aa-78 and your recent sign-ins, failed ones too, so a stranger's tries show
 * the account is always the session's, never a query value
 * an impersonating admin is recorded as the admin, so it shows here too
*/
const ACTIVITY_LIMIT = 50;
const SIGN_IN_LIMIT = 20;

function adminChange(row) {
  if (row.type === 'password.changed') return 'Reset by an administrator';
  if (row.type === 'points.changed' && row.sponsor) return `${row.detail} (${row.sponsor})`;
  return row.detail;
}

router.get('/profile/activity', requireLogin, async (req, res, next) => {
  try {
    const userId = req.session.user.id;
    const filters = { userId, byAdmin: true };
    const [rows, total, signIns] = await Promise.all([
      findEvents(filters, { limit: ACTIVITY_LIMIT }), countEvents(filters),
      findEvents({ userId, category: 'sign-ins' }, { limit: SIGN_IN_LIMIT }),
    ]);
    res.render('account-activity', {
      total, formatStamp,
      signIns: signIns.map(row => ({
        when: row.occurredAt, ok: row.type === 'login.succeeded', from: (row.detail || '').replace(/^from (an unknown address$)?/, ''),
      })),
      changes: rows.map(row => ({ when: row.occurredAt, what: row.label, detail: adminChange(row) })),
      limited: total > ACTIVITY_LIMIT, limit: ACTIVITY_LIMIT,
    });
  } catch (err) { next(err); }
});

router.get('/profile/edit', requireLogin, loadProfile, (req, res) => {
  renderProfile(req, res, req.profile, { editing: true });
});

router.post('/profile', requireLogin, requireFormToken, loadProfile, async (req, res, next) => {
  const read = key => (typeof req.body[key] === 'string' ? req.body[key].trim() : '');
  const values = { name: read('name'), email: read('email'), phone: read('phone') };

  const problems = [];
  if (!values.name || values.name.length > 255) problems.push('Enter a name (up to 255 characters).');
  if (!values.email || values.email.length > 255 || !EMAIL_PATTERN.test(values.email)) problems.push('Enter a valid email address.');
  if (values.phone.length > MAX_PHONE) problems.push(`Enter a phone number of up to ${MAX_PHONE} characters, or leave it blank.`);
  if (problems.length) {
    return renderProfile(req, res, req.profile, { editing: true, values, error: problems.join(' '), status: 400 });
  }

  try {
    // aa-38 a new address waits for its link, an account with none yet just takes it
    const current = req.profile.email;
    const pending = Boolean(current) && values.email !== current;
    if (pending) {
      await requestEmailChange(req.profile, values.email, confirmLink(req));
    }
    const updated = await updateUserContact(req.profile.id, { ...values, email: pending ? current : values.email });
    renderProfile(req, res, updated, {
      pending: pending ? await findPendingEmailChange(req.profile.id) : null,
      success: pending
        ? `Profile updated. We sent a confirmation link to ${values.email}. Your email stays ${current} until you open it.`
        : 'Profile updated successfully.',
    });
  } catch (err) {
    if (err instanceof DuplicateError) {
      return renderProfile(req, res, req.profile, { editing: true, values, error: err.message, status: 409 });
    }
    next(err);
  }
});

// aa-38 the link from the new inbox, no sign-in needed, the token is the proof
// GET only shows a button, so a mail scanner opening the link changes nothing
router.get('/profile/email/confirm/:token', async (req, res, next) => {
  try {
    const change = await findEmailChange(req.params.token);
    if (!change) return res.status(410).render('email-confirm', { state: 'expired' });
    res.render('email-confirm', { state: 'ask', email: change.new_email, token: formToken(req) });
  } catch (err) { next(err); }
});

router.post('/profile/email/confirm/:token', requireFormToken, async (req, res, next) => {
  try {
    const result = await confirmEmailChange(req.params.token);
    if (result.reason) return res.status(result.reason === 'taken' ? 409 : 410).render('email-confirm', { state: result.reason });
    res.render('email-confirm', { state: 'done', email: result.email });
  } catch (err) { next(err); }
});

// ---- Change password (logged-in user) -------------------------------------

function renderChangePassword(req, res, { error = null, status = 200 } = {}) {
  return res.status(status).render('change-password', {
    error, rules: PUBLIC_RULES, maxLength: MAX_PASSWORD_LENGTH, token: formToken(req),
    historyLimit: PASSWORD_HISTORY_LIMIT,
  });
}

router.get('/profile/password', requireLogin, (req, res) => {
  renderChangePassword(req, res);
});

router.post('/profile/password', requireLogin, requireFormToken, async (req, res, next) => {
  // Passwords are never trimmed: a leading or trailing space is part of the password.
  const field = key => (typeof req.body[key] === 'string' ? req.body[key] : '');
  const currentPassword = field('currentPassword');
  const newPassword = field('newPassword');
  const confirmPassword = field('confirmPassword');

  try {
    const account = await findUserCredentials(req.session.user.id);
    if (!account) return res.status(404).send('Your account could not be found.');

    if (!currentPassword || !(await verifyPassword(currentPassword, account.password_hash))) {
      return renderChangePassword(req, res, { error: 'Your current password is incorrect.', status: 400 });
    }
    // Each failed rule gets its own sentence so the user knows exactly what to fix.
    const problems = passwordProblems(newPassword);
    if (problems.length) return renderChangePassword(req, res, { error: problems.join(' '), status: 400 });
    // Story 22232 (AA-29): this form knows the current password, so comparing
    // the two strings answers the commonest mistake without a hash, and names
    // it precisely. Everything wider than that -- the last few passwords, and
    // the 72-byte case below -- comes back from the store as an error.
    if (newPassword === currentPassword) {
      return renderChangePassword(req, res, { error: 'Choose a new password that is different from your current one.', status: 400 });
    }
    if (newPassword !== confirmPassword) {
      return renderChangePassword(req, res, { error: 'The new password and confirmation do not match.', status: 400 });
    }

    // While an admin is impersonating, the session belongs to the account but
    // the person at the keyboard is the admin, and the log should say so.
    await updateUserPassword(account.id, newPassword, {
      method: 'profile',
      changedBy: req.session.impersonator ? req.session.impersonator.id : account.id,
    });

    // Backlog AA-14: a new password ends sessions elsewhere, so a password
    // changed because someone else had access actually locks them out. The
    // session doing the changing is stamped past the cutoff and stays.
    const cutoffMs = await revokeSessions(account.id);
    req.session.issuedAt = cutoffMs + 1;

    const profile = await findUserById(account.id);
    renderProfile(req, res, profile, {
      success: 'Your password was changed. Any other devices were signed out.',
    });
  } catch (err) {
    if (err instanceof SamePasswordError) {
      return renderChangePassword(req, res, { error: err.message, status: 400 });
    }
    next(err);
  }
});

// Backlog AA-13: end every session for this account at once, including this
// one. Stamping the account is all it takes: src/auth/session-revocation.js
// refuses anything issued earlier, on whatever device or instance it reaches.
// POST only, so a link or a prefetch cannot sign someone out.
router.post('/profile/sign-out-everywhere', requireLogin, requireFormToken, async (req, res, next) => {
  try {
    await revokeSessions(req.session.user.id);
    // This session was issued before the cutoff too, so it is already dead;
    // destroying it here just saves the visitor a wasted request.
    req.session.destroy((err) => {
      if (err) return next(err);
      res.clearCookie('connect.sid');
      res.redirect('/login?reason=everywhere');
    });
  } catch (err) { next(err); }
});

module.exports = router;
