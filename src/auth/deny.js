// aa-46 a signed-in user on a page their role can't use gets a real page saying why

const ROLE_LABELS = {
  driver: 'driver',
  sponsor: 'sponsor user',
  admin: 'administrator',
};

// needs only explains the refusal, never decides it
function denyAccess(req, res, { needs, detail = null } = {}) {
  const user = req.session.user || null;
  const needed = [].concat(needs || []).map((role) => ROLE_LABELS[role] || role);

  return res.status(403).render('403', {
    yourRole: user ? ROLE_LABELS[user.role] || user.role : null,
    needed,
    detail,
    attemptedPath: req.originalUrl,
  });
}

module.exports = { denyAccess, ROLE_LABELS };
