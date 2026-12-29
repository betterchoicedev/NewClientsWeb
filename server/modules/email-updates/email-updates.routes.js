const { Router } = require('express');
const ctrl = require('./email-updates.controller');
const { requireAuth } = require('../../middlewares/auth');
const { createLookupLimiter } = require('../invite/lookup-limit');

const router = Router();

// The person is always req.userId from the token, never the body.
router.get('/profile/email-updates', requireAuth, ctrl.get);
router.post('/profile/email-updates', requireAuth, ctrl.save);

// Public: opened from an email. POST only, so a mail scanner that opens links changes nothing.
// The token cannot be guessed; the limit is high because a mail company's button sends many people
// from one address.
router.post(
  '/email/unsubscribe',
  createLookupLimiter({ max: 600, message: 'Too many tries. Please try again in a minute.', code: 'too_many_tries' }),
  ctrl.unsubscribe,
);

module.exports = router;
