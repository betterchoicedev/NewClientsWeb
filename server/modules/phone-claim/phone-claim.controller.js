const { clientDB, adminDB } = require('../../config/db');
const svc = require('../../services/phone-claim');

const takeHelp = svc.createHelpLimiter();

function send(res, error, what) {
  if (!error.status || error.status >= 500) console.error(`${what} error:`, error);
  return res.status(error.status || 500).json({ error: error.status ? error.message : 'Request failed', code: error.code || null });
}

// POST /api/onboarding/phone-claim/start { phone, lang } -> { link, message, expiresAt }
async function start(req, res) {
  try {
    const data = await svc.startClaim(
      { userId: req.userId, userCode: req.userCode, phone: req.body?.phone, lang: req.body?.lang },
      { clientDB, adminDB }
    );
    res.set('Cache-Control', 'no-store');
    return res.json(data);
  } catch (error) {
    return send(res, error, 'POST /api/onboarding/phone-claim/start');
  }
}

// GET /api/onboarding/phone-claim/status -> { status, outcome, expiresAt, wrongNumber }
async function status(req, res) {
  try {
    const data = await svc.claimStatus({ userId: req.userId }, { adminDB });
    res.set('Cache-Control', 'no-store');
    return res.json(data);
  } catch (error) {
    return send(res, error, 'GET /api/onboarding/phone-claim/status');
  }
}

// POST /api/onboarding/phone-claim/complete -> { outcome, hint? }
async function complete(req, res) {
  try {
    const data = await svc.completeClaim(
      { userId: req.userId, userCode: req.userCode, email: req.authUser?.email || req.clientRecord?.email || null },
      { clientDB, adminDB }
    );
    res.set('Cache-Control', 'no-store');
    return res.json(data);
  } catch (error) {
    return send(res, error, 'POST /api/onboarding/phone-claim/complete');
  }
}

// POST /api/onboarding/phone-claim/help { phone } -> { sent }
async function help(req, res) {
  try {
    const data = await svc.requestHelp(
      { userId: req.userId, userCode: req.userCode, phone: req.body?.phone },
      { clientDB, adminDB },
      { take: takeHelp }
    );
    return res.json(data);
  } catch (error) {
    return send(res, error, 'POST /api/onboarding/phone-claim/help');
  }
}

module.exports = { start, status, complete, help };
