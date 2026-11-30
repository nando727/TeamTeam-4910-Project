// aa-45 the API enforces the same permissions as the pages, answering in JSON, never a login page

function requireApiLogin(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ error: 'You must be signed in to use this endpoint.' });
  }
  next();
}

// runs after requireApiLogin
function requireApiRole(...roles) {
  const allowed = roles.flat();
  return (req, res, next) => {
    if (!allowed.includes(req.session.user.role)) {
      return res.status(403).json({
        error: `This endpoint is for ${allowed.join(' or ')} accounts.`,
      });
    }
    next();
  };
}

module.exports = { requireApiLogin, requireApiRole };
