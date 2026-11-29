// aa-37 a changed email is announced to the old address, the last moment the real owner can be
// reached: otherwise the address is swapped, then the reset link and its notice both go to the taker

const { sendMail } = require('../mail/mailer');

function noticeText(previous, updated) {
  // UTC from this process's clock, no DATETIME crosses into Node
  const when = new Date().toUTCString();
  return [
    `Hi ${previous.name || previous.username},`,
    '',
    `The email address on your account (${previous.username}) was changed on ${when},`,
    'by someone signed in to the account.',
    '',
    `  was:  ${previous.email}`,
    `  now:  ${updated.email}`,
    '',
    'This message is going to the old address, because it is the last one that',
    'still reaches you. Everything else about the account, including password',
    'reset links, now goes to the new address.',
    '',
    'If you did not make this change, tell an administrator straight away:',
    'whoever did it can reset the password on your account from here.',
  ].join('\n');
}

async function notifyEmailChanged(previous, updated) {
  if (!previous || !updated) return null;
  // nothing to say if it didn't change, and nobody to tell if there was no address
  if (!previous.email || previous.email === updated.email) return null;

  return sendMail({
    to: previous.email,
    subject: 'Good Driver Incentive Program: the email address on your account was changed',
    text: noticeText(previous, updated),
  });
}

// aa-37 a changed name or phone is announced to the account's address
const DETAILS = [['name', 'Name'], ['phone', 'Phone']];

async function notifyDetailsChanged(previous, updated) {
  if (!previous || !updated || !updated.email) return null;
  const changed = DETAILS.filter(([key]) => (previous[key] || null) !== (updated[key] || null));
  if (!changed.length) return null;

  const lines = changed.flatMap(([key, label]) => [
    `  ${label} was:  ${previous[key] || '(none)'}`,
    `  ${label} now:  ${updated[key] || '(none)'}`,
  ]);
  return sendMail({
    to: updated.email,
    subject: 'Good Driver Incentive Program: your account details were changed',
    text: [
      `Hi ${updated.name || updated.username},`,
      '',
      `The details on your account (${updated.username}) were changed on ${new Date().toUTCString()}.`,
      '',
      ...lines,
      '',
      'If you made this change, there is nothing to do.',
      'If you did not, tell your sponsor or an administrator.',
    ].join('\n'),
  });
}

module.exports = { notifyEmailChanged, notifyDetailsChanged };
