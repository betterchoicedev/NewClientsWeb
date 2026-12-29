const { Router } = require('express');
const express = require('express');
const ctrl = require('./billing.controller');
const { requireAuth } = require('../../middlewares/auth');
const { buildStripeWebhookHandler } = require('../../services/stripe.service');
const { clientDB, adminDB } = require('../../config/db');
const { sendWhatsAppWelcomeByUserId } = require('../../services/whatsapp.service');

const router = Router();

// Stripe webhook — raw body required for signature verification
router.post('/webhooks/stripe', express.raw({ type: '*/*' }), (req, res, next) => {
  const handler = buildStripeWebhookHandler({ clientDB, adminDB, sendWhatsAppWelcomeByUserId });
  handler(req, res).catch(next);
});

// Apply JSON body parser for all other billing routes
router.use(express.json({ limit: '20mb' }));

router.get( '/exchange-rates',                                   ctrl.getExchangeRates);
router.post('/stripe/create-checkout-session',     requireAuth,  ctrl.createCheckoutSession);
router.post(['/subscription/validate-access-code', '/pricing/validate-access-code'], ctrl.validateAccessCode);
router.post('/stripe/process-checkout-session',    requireAuth,  ctrl.processCheckoutSession);
router.post('/stripe/create-portal-session',       requireAuth,  ctrl.createPortalSession);
router.get( '/stripe/membership-prices',          requireAuth,  ctrl.getMembershipPrices);
router.get( '/stripe/my-subscription',             requireAuth,  ctrl.getMySubscription);
router.post('/stripe/cancel-my-subscription',      requireAuth,  ctrl.cancelMySubscription);

module.exports = router;
