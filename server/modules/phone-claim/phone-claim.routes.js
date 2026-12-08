const { Router } = require('express');
const ctrl = require('./phone-claim.controller');
const { requireAuth } = require('../../middlewares/auth');

const router = Router();

// "This phone number is already registered" at sign-up: prove the number on WhatsApp and
// continue with the account that already holds it (services/phone-claim.js).
// The person is always the signed-in one. /api/onboarding/ is in PROTECTED_API_PREFIXES.
router.post('/onboarding/phone-claim/start',    requireAuth, ctrl.start);
router.get( '/onboarding/phone-claim/status',   requireAuth, ctrl.status);
router.post('/onboarding/phone-claim/complete', requireAuth, ctrl.complete);
router.post('/onboarding/phone-claim/help',     requireAuth, ctrl.help);

module.exports = router;
