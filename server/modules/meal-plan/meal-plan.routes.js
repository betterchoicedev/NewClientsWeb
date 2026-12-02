const { Router } = require('express');
const ctrl = require('./meal-plan.controller');
const { requireAuth } = require('../../middlewares/auth');

const router = Router();

// "Not quite right? Change my plan": the client asks for a new AI plan (max 3).
// Both sit under /api/meal-plan, which is in PROTECTED_API_PREFIXES.
router.get( '/meal-plan/regenerations', requireAuth, ctrl.regenerationStatus);
router.post('/meal-plan/regenerate',    requireAuth, ctrl.regenerate);

// The app's onboarding asks for a first plan through here. The user_code comes from the session.
router.post('/meal-plan/build',         requireAuth, ctrl.build);

module.exports = router;
