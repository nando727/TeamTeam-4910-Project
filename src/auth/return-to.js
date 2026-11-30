// aa-10 back to the page asked for after logging in; checked before saving, or it's an open redirect

// a path on this site only: one leading slash, no protocol, host, backslash or control characters
function safeReturnPath(url) {
  if (typeof url !== 'string') return null;
  if (url.length === 0 || url.length > 512) return null;
  if (!url.startsWith('/')) return null;
  if (url.startsWith('//')) return null;        // protocol-relative: //evil.example
  if (url.includes('\\')) return null;          // some browsers treat \ as /
  if (/[\x00-\x1f\x7f]/.test(url)) return null; // control characters
  if (url.startsWith('/login') || url.startsWith('/logout')) return null;
  return url;
}

// GET only: replaying a POST would submit a form the user never saw
function rememberAndRedirect(req, res) {
  if (req.method === 'GET') {
    const target = safeReturnPath(req.originalUrl);
    if (target) req.session.returnTo = target;
  }
  return res.redirect('/login');
}

// saved before regenerate(), cleared so it's used once
function takeReturnTo(savedPath) {
  return safeReturnPath(savedPath) || '/';
}

module.exports = { safeReturnPath, rememberAndRedirect, takeReturnTo };
