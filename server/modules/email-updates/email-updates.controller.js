const { clientDB, adminDB } = require('../../config/db');
const svc = require('../../services/email-updates');

function handler(name, run) {
  return async (req, res) => {
    try {
      const data = await run(req);
      res.set('Cache-Control', 'no-store');
      return res.json({ data });
    } catch (error) {
      if (!error.status || error.status >= 500) console.error(`${name} error:`, error);
      return res.status(error.status || 500).json({ error: error.message || 'Request failed', code: error.code || null });
    }
  };
}

const get = handler('GET /api/profile/email-updates', (req) => svc.getEmailUpdates(req.userId, { clientDB }));
const save = handler('POST /api/profile/email-updates', (req) => svc.setEmailUpdates(req.userId, req.body, { clientDB, adminDB }));
// The token is in the address, so a mail app's own "Unsubscribe" button can call it too (RFC 8058).
const unsubscribe = handler('POST /api/email/unsubscribe', (req) => svc.unsubscribe(req.query.t, { clientDB, adminDB }));

module.exports = { get, save, unsubscribe };
