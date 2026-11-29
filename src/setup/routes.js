// aa-48 a new user claims their account; the token is the only credential, so every handler rechecks it

const express = require('express');
const { updateUserPassword } = require('../users/store');
const { findValidToken, consumeToken } = require('../auth/setup-tokens');
const { formToken, requireFormToken } = require('../auth/form-token');
const { PUBLIC_RULES, MAX_PASSWORD_LENGTH, passwordProblems } = require('../auth/password-policy');

const router = express.Router();

function renderExpired(res) {
  return res.status(410).render('setup-expired');
}

function renderForm(req, res, { error = null, status = 200 } = {}) {
  return res.status(status).render('setup', {
    token: req.params.token,
    formToken: formToken(req),
    rules: PUBLIC_RULES,
    maxLength: MAX_PASSWORD_LENGTH,
    error,
  });
}

router.get('/setup/:token', async (req, res, next) => {
  try {
    const setupToken = await findValidToken(req.params.token);
    if (!setupToken) return renderExpired(res);
    renderForm(req, res);
  } catch (err) {
    next(err);
  }
});

router.post('/setup/:token', requireFormToken, async (req, res, next) => {
  try {
    const setupToken = await findValidToken(req.params.token);
    if (!setupToken) return renderExpired(res);

    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const confirmation = typeof req.body.confirmPassword === 'string' ? req.body.confirmPassword : '';

    // Same complexity rules as every other password form; each failed rule
    // gets its own sentence.
    const problems = passwordProblems(password);
    if (problems.length) {
      return renderForm(req, res, { error: problems.join(' '), status: 400 });
    }
    if (password !== confirmation) {
      return renderForm(req, res, { error: 'Both passwords must match.', status: 400 });
    }

    // spend the link first, so of two racing submits only one gets through
    const consumed = await consumeToken(setupToken.id);
    if (!consumed) return renderExpired(res);

    // the same password write as every other form, nobody is signed in
    await updateUserPassword(setupToken.user_id, password, { method: 'setup-link' });

    res.redirect('/login?setup=1');
  } catch (err) {
    next(err);
  }
});

module.exports = router;
