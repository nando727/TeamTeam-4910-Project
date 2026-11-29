// the one place mail is sent from; callers use sendMail(), never a transport

const nodemailer = require('nodemailer');

// aa-20 MAIL_TRANSPORT picks smtp; the default 'console' works with no settings and still shows links
const DEFAULT_PORT = 587;

function smtpSettings() {
  const port = Number.parseInt(process.env.MAIL_PORT, 10);
  return {
    host: process.env.MAIL_HOST,
    port: Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT,
    user: process.env.MAIL_USER,
    password: process.env.MAIL_PASSWORD,
    from: process.env.MAIL_FROM,
  };
}

// names only, MAIL_PASSWORD is one of these values
function missingSmtpSettings() {
  const { host, user, password, from } = smtpSettings();
  return Object.entries({ MAIL_HOST: host, MAIL_USER: user, MAIL_PASSWORD: password, MAIL_FROM: from })
    .filter(([, value]) => !value)
    .map(([name]) => name);
}

// whether mail really leaves the machine, the same test activeTransport() makes
function mailIsConfigured() {
  return (process.env.MAIL_TRANSPORT || 'console') === 'smtp' && missingSmtpSettings().length === 0;
}

let cached = { key: null, transporter: null };

function smtpTransporter(settings) {
  const key = `${settings.host}:${settings.port}:${settings.user}`;
  if (cached.key !== key) {
    cached = {
      key,
      transporter: nodemailer.createTransport({
        host: settings.host,
        port: settings.port,
        secure: settings.port === 465,
        auth: { user: settings.user, pass: settings.password },
        // a page waits on this, so a silent server can't hold it open for minutes
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 15000,
      }),
    };
  }
  return cached.transporter;
}

const transports = {
  console(message) {
    const lines = [
      '--- email ---',
      `To:      ${message.to}`,
      `Subject: ${message.subject}`,
      '',
      message.text,
      '--- end email ---',
    ];
    console.log(lines.join('\n'));
  },

  silent() {},

  // Real delivery. The deployed environment uses Gmail's SMTP server
  // (smtp.gmail.com, port 587) with a Google app password, but any SMTP server
  // works. Returns nodemailer's result, which carries the message id.
  async smtp(message) {
    const settings = smtpSettings();
    return smtpTransporter(settings).sendMail({
      from: settings.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
    });
  },
};

// Enough to tell an address from a placeholder such as "(no email on file)".
const ADDRESS_PATTERN = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

// For the line logged on every successful send: enough to recognize the
// recipient without writing every address into the log in full.
function maskAddress(address) {
  const [local, domain] = String(address).trim().split('@');
  return domain ? `${local.slice(0, 1)}***@${domain}` : '***';
}

const outbox = [];
const MAX_OUTBOX = 50;

// The name of the transport a message will go through: 'smtp', 'console', or
// 'silent'. Callers use it to say whether an email really went out.
function activeTransportName() {
  const name = process.env.MAIL_TRANSPORT || 'console';

  // smtp without its settings would drop every message silently, so say what's missing and fall back
  if (name === 'smtp') {
    const missing = missingSmtpSettings();
    if (missing.length) {
      console.error(
        `MAIL_TRANSPORT=smtp but ${missing.join(', ')} ` +
        `${missing.length === 1 ? 'is' : 'are'} not set; writing mail to the log instead.`
      );
      return 'console';
    }
  }

  return transports[name] ? name : 'console';
}

// a failed send never breaks what triggered it: the user is still created
async function sendMail({ to, subject, text }) {
  if (!to || !subject) throw new Error('sendMail needs at least a "to" and a "subject".');

  const message = { to, subject, text: text || '', sentAt: new Date() };
  const transport = activeTransportName();
  message.transport = transport;

  try {
    if (transport === 'smtp' && !ADDRESS_PATTERN.test(String(to).trim())) {
      // An account with no address on file. The console transport still shows
      // such a message during development, but a real server can only refuse
      // it, and the reset or setup link inside would vanish without a trace.
      // Saying so here is the trace.
      message.delivered = false;
      message.skipped = true;
      message.error = 'No email address on file.';
      console.log(`[mail] "${subject}" was not sent: no email address on file.`);
    } else {
      const info = await transports[transport](message);
      message.delivered = true;
      // Without this line a delivery leaves nothing in the log, which is what
      // made "nobody is getting emails" impossible to check.
      if (transport === 'smtp') {
        console.log(`[mail] Sent "${subject}" to ${maskAddress(to)}${info && info.messageId ? ` ${info.messageId}` : ''}`);
      }
    }
  } catch (err) {
    message.delivered = false;
    message.error = err.message;
    console.error(`Could not send mail to ${to}: ${err.message}`);
  }

  outbox.push(message);
  if (outbox.length > MAX_OUTBOX) outbox.shift();
  return message;
}

function sentMessages() {
  return [...outbox];
}

function clearOutbox() {
  outbox.length = 0;
}

// the transporter is cached, so a test that changes settings needs a fresh one
function resetTransport() {
  cached = { key: null, transporter: null };
}

module.exports = { sendMail, sentMessages, clearOutbox, resetTransport, missingSmtpSettings, mailIsConfigured, maskAddress };
