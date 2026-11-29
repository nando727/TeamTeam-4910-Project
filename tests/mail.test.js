// aa-20 account mail: written to the log by default, sent over SMTP when configured
// a mail that cannot go out is logged and reported, never thrown at the caller
import { createRequire } from 'node:module';
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const require = createRequire(import.meta.url);
const nodemailer = require('nodemailer');
const { sendMail, sentMessages, clearOutbox, resetTransport, missingSmtpSettings } = require('../src/mail/mailer');

const MAIL_VARS = ['MAIL_TRANSPORT', 'MAIL_HOST', 'MAIL_PORT', 'MAIL_USER', 'MAIL_PASSWORD', 'MAIL_FROM'];
const saved = Object.fromEntries(MAIL_VARS.map(k => [k, process.env[k]]));
const SECRET = 'abcd efgh ijkl mnop-should-never-be-logged';

let sent;      // what nodemailer was asked to send
let created;   // the options each transporter was built with

function smtp(overrides = {}) {
  const settings = {
    MAIL_TRANSPORT: 'smtp', MAIL_HOST: 'smtp.gmail.com', MAIL_PORT: '587',
    MAIL_USER: 'team@gmail.example', MAIL_PASSWORD: SECRET, MAIL_FROM: 'team@gmail.example', ...overrides,
  };
  for (const [key, value] of Object.entries(settings)) {
    if (value === null) delete process.env[key]; else process.env[key] = value;
  }
}

beforeEach(() => {
  sent = [];
  created = [];
  clearOutbox();
  resetTransport();
  vi.spyOn(nodemailer, 'createTransport').mockImplementation((options) => {
    created.push(options);
    return { sendMail: async (message) => { sent.push(message); return { messageId: 'test' }; } };
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  MAIL_VARS.forEach(k => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
  resetTransport();
  clearOutbox();
});

const send = (to = 'driver1@example.com') => sendMail({ to, subject: 'Reset your password', text: 'http://localhost/setup/abc' });
const errors = () => console.error.mock.calls.flat().join(' ');

describe('the log transport', () => {
  test('is the default: the message is written to the log and kept in order for callers and tests', async () => {
    delete process.env.MAIL_TRANSPORT;
    await send('first@example.com');
    await send('second@example.com');

    expect(nodemailer.createTransport).not.toHaveBeenCalled();
    expect(console.log.mock.calls.flat().join('\n')).toContain('http://localhost/setup/abc');
    expect(sentMessages().map(m => [m.to, m.delivered])).toEqual([['first@example.com', true], ['second@example.com', true]]);
  });

  test('an unknown transport name falls back to it', async () => {
    smtp({ MAIL_TRANSPORT: 'carrier-pigeon' });
    expect((await send()).delivered).toBe(true);
    expect(sent).toEqual([]);
  });

  test('a message with no recipient or no subject is refused', async () => {
    await expect(sendMail({ subject: 'No recipient' })).rejects.toThrow('sendMail needs');
    await expect(sendMail({ to: 'someone@example.com' })).rejects.toThrow('sendMail needs');
  });
});

describe('SMTP', () => {
  test('sends the sender, recipient, subject and body, over one reused transporter', async () => {
    smtp();
    await send();
    await send();

    expect(sent[0]).toEqual({ from: 'team@gmail.example', to: 'driver1@example.com', subject: 'Reset your password', text: 'http://localhost/setup/abc' });
    expect(nodemailer.createTransport).toHaveBeenCalledTimes(1);
  });

  test.each([['587', 587, false], ['465', 465, true], ['the usual one', 587, false]])(
    'port %s connects on %i with TLS from the start: %s',
    async (setting, port, secure) => {
      smtp({ MAIL_PORT: setting });
      await send();
      expect(created[0]).toMatchObject({ port, secure });
    },
  );

  test('the connection cannot hang a page open indefinitely', async () => {
    smtp();
    await send();
    expect(created[0].connectionTimeout).toBeLessThanOrEqual(15000);
    expect(created[0].socketTimeout).toBeLessThanOrEqual(20000);
  });

  test('missing settings are named, never the password, and the mail goes to the log instead', async () => {
    smtp({ MAIL_HOST: null, MAIL_PASSWORD: '' });

    expect((await send()).delivered).toBe(true);
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
    expect(missingSmtpSettings()).toEqual(['MAIL_HOST', 'MAIL_PASSWORD']);
    expect(errors()).toContain('MAIL_HOST');
    expect(errors()).not.toContain(SECRET);
  });
});

describe('a mail that cannot go out', () => {
  test('a refusing server is recorded with the recipient and reason, and the caller is not broken', async () => {
    smtp();
    nodemailer.createTransport.mockImplementation(() => ({ sendMail: async () => { throw new Error('535 Username and Password not accepted'); } }));

    const message = await send();

    expect(message).toMatchObject({ delivered: false, error: expect.stringMatching(/not accepted/) });
    expect(sentMessages().at(-1).delivered).toBe(false);
    expect(errors()).toContain('driver1@example.com');
  });

  test('a failing log transport is reported the same way', async () => {
    process.env.MAIL_TRANSPORT = 'console';
    console.log.mockImplementation(() => { throw new Error('transport is down'); });

    expect(await send()).toMatchObject({ delivered: false, error: 'transport is down' });
    expect(console.error).toHaveBeenCalled();
  });
});
