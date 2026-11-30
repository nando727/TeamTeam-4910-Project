// aa-25 the owner is told when their password changes
// called from updateUserPassword, so no route can forget it; reads no database itself

const { sendMail } = require('../mail/mailer');

// says which route did it, so the owner can tell their own reset from one done for them
const SOURCE_WORDING = {
  profile: 'The change was made from your profile page, by someone already signed in to your account.',
  'admin-reset': 'The password was reset for you by an administrator.',
  'reset-link': 'The password was reset using a password reset link.',
};

// a first password from a setup link isn't news; an unknown method is still announced
const QUIET_METHODS = ['setup-link'];

function notifiesFor(method) {
  return !QUIET_METHODS.includes(method);
}

// only links when APP_BASE_URL is set, never to a localhost URL the reader can't open
function recoveryAdvice() {
  const base = process.env.APP_BASE_URL;
  const where = base
    ? `reset your password now:\n\n  ${base.replace(/\/+$/, '')}/forgot-password\n`
    : 'use the "Forgot password" link on the sign-in page to set a new one.';
  return `If this was not you, ${where}\nThen tell an administrator, so the account can be checked.`;
}

function noticeText({ name, username, method }) {
  // this process's clock in UTC, so no DATETIME crosses into Node
  const when = new Date().toUTCString();
  const source = SOURCE_WORDING[method] || 'How the change was made was not recorded.';
  return [
    `Hi ${name || username},`,
    '',
    `The password for your account (${username}) was changed on ${when}.`,
    source,
    '',
    'Any other devices signed in to your account were signed out.',
    '',
    recoveryAdvice(),
  ].join('\n');
}

// never the password, its hash or a token
async function notifyPasswordChanged(account, { method } = {}) {
  if (!account || !notifiesFor(method)) return null;

    // seeded accounts have no address: log it rather than fail an SMTP send
  if (!account.email) {
    console.log(`[password-notice] no email on file for ${account.username}; no notice sent`);
    return null;
  }

  return sendMail({
    to: account.email,
    subject: 'Good Driver Incentive Program: your password was changed',
    text: noticeText({ name: account.name, username: account.username, method }),
  });
}

module.exports = { notifyPasswordChanged, notifiesFor, SOURCE_WORDING, QUIET_METHODS };
