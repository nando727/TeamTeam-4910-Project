/* aa-13 refuses sessions issued before the account's cutoff (users.sessions_valid_from)
 * works across devices and servers without finding the sessions; kept after aa-71 because it
 * also covers a session saved between a delete and the reply
*/

const { sessionsRevokedSince } = require('../users/store');

function wantsJson(req) {
  return req.path.startsWith('/api') || req.path.startsWith('/session/');
}

async function check(req, res, next) {
  if (!req.session || !req.session.user) return next();

  // while impersonating it's the admin's session, so the admin's revocations end it
  const owner = req.session.impersonator || req.session.user;
  // compared in MySQL; a session in the cutoff's own second is refused
  const revoked = await sessionsRevokedSince(owner.id, req.session.issuedAt || 0);
  if (!revoked) return next();

  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie('connect.sid');
    if (wantsJson(req)) {
      return res.status(401).json({
        success: false,
        error: 'You were signed out of all sessions. Please log in again.',
      });
    }
    res.redirect('/login?reason=everywhere');
  });
}

function sessionRevocation(req, res, next) {
  check(req, res, next).catch(next);
}

module.exports = { sessionRevocation };
