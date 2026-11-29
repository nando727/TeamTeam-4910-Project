// inf-09 one line per application error, written to the app's log, which
// Elastic Beanstalk streams to CloudWatch. Time, method, path, status, and who
// was signed in, then the stack. The query string is left out, and anything in
// the path that looks like a token (setup and reset links) is masked. Request
// bodies and headers are never logged, so no password or cookie can be.
const TOKEN_LIKE = /[A-Za-z0-9_-]{20,}/g;

function safePath(req) {
  return String(req.path || req.originalUrl || '').split('?')[0].replace(TOKEN_LIKE, '[redacted]').slice(0, 200);
}

function logError(err, req, log = console) {
  const status = Number(err && (err.status || err.statusCode)) || 500;
  const user = req.session && req.session.user ? `user=${req.session.user.id}` : 'user=-';
  const stack = (err && err.stack) || String(err);
  log.error(`[error] ${new Date().toISOString()} ${req.method} ${safePath(req)} ${status} ${user}\n${stack}`);
}

module.exports = { logError, safePath };
