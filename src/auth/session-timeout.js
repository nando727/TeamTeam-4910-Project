// aa-5 an idle session expires; the server decides, not a cookie maxAge, so an expired
// session can still be told apart from a stranger (aa-6)

const DEFAULT_IDLE_MINUTES = 30;

function idleLimitMs() {
  const minutes = Number.parseFloat(process.env.SESSION_IDLE_MINUTES);
  const safe = Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_IDLE_MINUTES;
  return safe * 60 * 1000;
}

const DEFAULT_WARNING_MINUTES = 5;

// never more than half the idle window, so a short demo window still warns
function warningLeadMs() {
  const minutes = Number.parseFloat(process.env.SESSION_WARNING_MINUTES);
  const safe = Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_WARNING_MINUTES;
  return Math.min(safe * 60 * 1000, Math.floor(idleLimitMs() / 2));
}

function remainingMs(req) {
  const lastActivity = (req.session && req.session.lastActivity) || 0;
  return Math.max(0, lastActivity + idleLimitMs() - Date.now());
}

function idleLimitLabel() {
  const minutes = idleLimitMs() / 60000;
  if (minutes >= 1) {
    const rounded = Math.round(minutes);
    return `${rounded} ${rounded === 1 ? 'minute' : 'minutes'}`;
  }
  const seconds = Math.max(1, Math.round(minutes * 60));
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

// Requests a page makes on its own, with nobody clicking anything. These do
// not count as activity, for two reasons that turned out to be the same one.
//
// Sliding the window for them would let a tab left open keep a session alive
// through its own background fetches, which is the opposite of an idle limit.
// And sliding the window is a write: express-session saves the whole session
// whenever anything in it changes. A background fetch that writes the session
// can finish *after* a request the user made a moment later, and put back the
// copy it loaded first -- which is how an item added to the cart while the
// alerts were still loading simply vanished. A request that changes nothing is
// only touched (its expiry extended), never rewritten.
const BACKGROUND_PATHS = ['/points/alerts'];
const isBackgroundRequest = req => req.method === 'GET' && BACKGROUND_PATHS.includes(req.path);

function sessionTimeout(req, res, next) {
  if (!req.session || !req.session.user) return next();

  const lastActivity = req.session.lastActivity || 0;
  if (Date.now() - lastActivity <= idleLimitMs()) {
    // slides the window: the limit measures inactivity,
    // not time since login. Not for the page's own background requests.
    if (!isBackgroundRequest(req)) req.session.lastActivity = Date.now();
    return next();
  }

  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie('connect.sid');
    // background requests get JSON they can read, not a redirect
    if (req.path.startsWith('/api') || req.path.startsWith('/session/')) {
      return res.status(401).json({
        success: false,
        error: 'Your session expired. Please log in again.',
      });
    }
    res.redirect('/login?expired=1');
  });
}

module.exports = { sessionTimeout, idleLimitMs, idleLimitLabel, warningLeadMs, remainingMs, isBackgroundRequest, BACKGROUND_PATHS };
