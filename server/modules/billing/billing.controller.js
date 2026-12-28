const stripe = require('../../config/stripe');
const { clientDB, adminDB } = require('../../config/db');
const { isDigitalOnlyPlan, isMembershipPrice, membershipPlanKey, getDigitalOnlyAmount } = require('../../utils/helpers');
const {
  DIGITAL_ONLY_PRICE_ID,
  MEMBERSHIP_MONTHLY_PRICE_ID,
  MEMBERSHIP_YEARLY_PRICE_ID,
  MEMBERSHIP_PORTAL_CONFIGURATION_ID,
  BOI_EXCHANGE_RATES_URL,
} = require('../../utils/constants');
const { handleCheckoutCompleted, handleSubscriptionCreated, handleSubscriptionUpdated } = require('../../services/stripe.service');
const { getMembershipOffer, toPublicOffer } = require('../../services/membership-pricing');
const {
  COMPANY_OFFER_SUBSCRIPTION_TYPE,
  offerPlanForPrice,
  toPublicCompanyOffer,
  offerSubscriptionMetadata,
  isCompanyOfferSubscription,
  buildOfferProgress,
  getUserCompanyOffer,
} = require('../../services/company-offer');
const { isFreeMonthRow, freeMonthCheckoutTrialEnd, defaultCardTrialDays } = require('../../services/paywall-flow');

function loadUserCompanyOffer(userId) {
  const { resolveUserCompany } = require('../onboarding/onboarding.service');
  return getUserCompanyOffer(userId, { clientDB, adminDB, resolveUserCompany });
}

// The clients row when the user is on the no-card free month, else null. Strict: a read that
// failed throws, so a checkout never charges earlier because we could not look.
async function loadFreeMonthRow(userId, { strict = false } = {}) {
  if (!userId) return null;
  try {
    const { data, error } = await clientDB
      .from('clients')
      .select('subscription_type, subscription_status, subscription_expires_at')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return isFreeMonthRow(data) ? data : null;
  } catch (err) {
    if (strict) throw err;
    console.warn('Could not load free month state', err.message);
    return null;
  }
}

// True when the user already had a subscription or a card trial. The free days at
// checkout are for a first subscription only: without this, cancelling before the first
// charge and subscribing again would give another free month every time.
async function hadSubscriptionBefore(userId) {
  if (!userId) return false;
  try {
    const { data, error } = await clientDB
      .from('stripe_subscriptions')
      .select('stripe_subscription_id')
      .eq('user_id', userId)
      .limit(1);
    if (error) throw error;
    return (data || []).length > 0;
  } catch (err) {
    console.warn('Could not check for an earlier subscription', err.message);
    return false;
  }
}

// A membership in one of these states is still being billed.
const LIVE_SUBSCRIPTION_STATUSES = new Set(['trialing', 'active', 'past_due', 'unpaid']);

function isLiveMembership(subscription, userId) {
  if (!LIVE_SUBSCRIPTION_STATUSES.has(subscription?.status)) return false;
  // Two accounts can share one Stripe customer (same email): only this user's own counts.
  const owner = subscription.metadata?.user_id;
  if (owner && owner !== userId) return false;
  const price = subscription.items?.data?.[0]?.price;
  return isMembershipPrice(price?.id, price?.product) || isCompanyOfferSubscription(subscription);
}

// What Stripe lists for one customer. A saved customer that Stripe no longer knows has nothing.
async function listFor(customer, list) {
  try {
    return (await list(customer)).data || [];
  } catch (err) {
    if (err?.code === 'resource_missing') return [];
    throw err;
  }
}

// Whose plan this is when Stripe does not say: our own row knows.
async function savedForSomeoneElse(subscriptionId, userId) {
  const { data, error } = await clientDB
    .from('stripe_subscriptions')
    .select('user_id')
    .eq('stripe_subscription_id', subscriptionId)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data?.user_id && data.user_id !== userId);
}

// The membership this user already pays for, or null. Asks Stripe, not only our table: our row
// arrives by webhook, so it can be missing right after a payment or stale after a cancellation.
async function findLiveMembership(userId, customerIds) {
  for (const customerId of customerIds) {
    const subs = await listFor(customerId, (customer) => stripe.subscriptions.list({ customer, status: 'all', limit: 20 }));
    for (const sub of subs) {
      if (!isLiveMembership(sub, userId)) continue;
      if (sub.metadata?.user_id || !(await savedForSomeoneElse(sub.id, userId))) return sub;
    }
  }
  // Our own row says whose plan it is, also when Stripe still has the login they used before.
  const row = await findCurrentSubscription(userId);
  if (!row?.stripe_subscription_id) return null;
  try {
    const sub = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    const own = { ...sub, metadata: { ...sub.metadata, user_id: userId } };
    return isLiveMembership(own, userId) ? own : null;
  } catch (err) {
    if (err?.code === 'resource_missing') return null;
    throw err;
  }
}

// This user's unpaid checkouts that can still be paid, newest first.
async function openCheckouts(userId, customerIds) {
  const lists = await Promise.all(
    customerIds.map((id) => listFor(id, (customer) => stripe.checkout.sessions.list({ customer, limit: 50 }))),
  );
  return lists
    .flat()
    .filter((s) => s.status === 'open' && s.mode === 'subscription' && s.metadata?.user_id === userId)
    .sort((x, y) => (y.created || 0) - (x.created || 0) || (x.id < y.id ? 1 : -1));
}

const closeCheckouts = (sessions) => Promise.all(sessions.map((s) => stripe.checkout.sessions.expire(s.id)));

// Every Stripe customer that can hold this user's plan or an open checkout: after an email change,
// or when two were made by mistake, there is more than one.
async function stripeCustomerIds(userId, currentId, sameEmail) {
  const [found, rows] = await Promise.all([
    stripe.customers.search({ query: `metadata['user_id']:'${userId}'`, limit: 20 }).catch((err) => {
      console.warn('Could not search for older Stripe customers', err.message);
      return { data: [] };
    }),
    clientDB.from('stripe_subscriptions').select('stripe_customer_id').eq('user_id', userId),
  ]);
  if (rows.error) throw rows.error;
  const ids = [
    currentId,
    ...sameEmail.map((c) => c.id),
    ...(found.data || []).map((c) => c.id),
    ...(rows.data || []).map((r) => r.stripe_customer_id),
  ];
  return [...new Set(ids.filter(Boolean))];
}

// Writes a membership and the access it gives, from what Stripe says now. "Created" saves a new
// row; "updated" corrects an old row or access that was missed. Nothing to do when both are right:
// each of them also finishes onboarding, which builds a meal plan.
async function saveMembership(subscription, userId) {
  const own = subscription.metadata?.user_id
    ? subscription
    : { ...subscription, metadata: { ...subscription.metadata, user_id: userId } };
  const { data: row } = await clientDB
    .from('stripe_subscriptions')
    .select('status')
    .eq('stripe_subscription_id', own.id)
    .maybeSingle();
  if (!row) {
    const { sendWhatsAppWelcomeByUserId } = require('../../services/whatsapp.service');
    await handleSubscriptionCreated(own, { clientDB, adminDB, sendWhatsAppWelcomeByUserId });
    return;
  }
  const { data: client } = await clientDB
    .from('clients')
    .select('subscription_status, onboarding_completed')
    .eq('user_id', userId)
    .maybeSingle();
  const right = row.status === own.status && client?.subscription_status === own.status && client?.onboarding_completed;
  if (!right) await handleSubscriptionUpdated(own, { clientDB, adminDB });
}

// Days until a free-month user's first charge if they pay now (0 = charged at once).
function freeMonthTrialDays(row, now = Date.now()) {
  const trialEnd = freeMonthCheckoutTrialEnd(row, new Date(now));
  return trialEnd ? Math.floor((trialEnd * 1000 - now) / 86_400_000) : 0;
}

// The moment of that first charge, the same value checkout sends to Stripe. The app shows its
// date: counting whole days from now can land one day after the real charge.
function freeMonthFirstChargeAt(row, now = Date.now()) {
  const trialEnd = freeMonthCheckoutTrialEnd(row, new Date(now));
  return trialEnd ? new Date(trialEnd * 1000).toISOString() : null;
}

async function getExchangeRates(req, res) {
  try {
    const response = await fetch(BOI_EXCHANGE_RATES_URL);
    const data = await response.json();
    res.json(data);
  } catch (err) {
    console.warn('BOI exchange rates fetch failed:', err.message);
    res.status(502).json({ error: 'Failed to fetch exchange rates' });
  }
}

async function checkCommitmentPeriods(req, res) {
  try {
    const { data: subscriptions, error: fetchError } = await clientDB
      .from('stripe_subscriptions')
      .select('*')
      .eq('status', 'active')
      .not('commitment_end_date', 'is', null)
      .not('cancel_at_period_end', 'eq', true);

    if (fetchError) return res.status(500).json({ error: 'Failed to fetch subscriptions' });

    const now = new Date();
    let cancelledCount = 0;
    const results = [];

    for (const sub of subscriptions || []) {
      const commitmentEndDate = new Date(sub.commitment_end_date);
      if (now >= commitmentEndDate) {
        try {
          const updatedSubscription = await stripe.subscriptions.update(sub.stripe_subscription_id, { cancel_at_period_end: true });
          const { error: updateError } = await clientDB.from('stripe_subscriptions').update({ cancel_at_period_end: true, updated_at: new Date().toISOString() }).eq('stripe_subscription_id', sub.stripe_subscription_id);
          if (!updateError) {
            cancelledCount++;
            results.push({ subscriptionId: sub.stripe_subscription_id, commitmentEndDate: commitmentEndDate.toISOString(), periodEndDate: new Date(updatedSubscription.current_period_end * 1000).toISOString(), status: 'cancelled_at_period_end' });
          }
        } catch (error) {
          results.push({ subscriptionId: sub.stripe_subscription_id, error: error.message });
        }
      }
    }

    res.json({ message: `Checked ${subscriptions?.length || 0} subscriptions. Auto-cancelled ${cancelledCount}.`, checked: subscriptions?.length || 0, cancelled: cancelledCount, results });
  } catch (error) {
    console.error('❌ Error checking commitment periods:', error);
    res.status(500).json({ error: error.message || 'Failed to check commitment periods' });
  }
}

async function syncToDatabase(req, res) {
  try {
    const { customerId } = req.body;
    if (!customerId) return res.status(400).json({ error: 'Customer ID (user_id) is required' });

    const customers = await stripe.customers.list({ limit: 100 });
    const matchingCustomers = customers.data.filter(c => c.metadata?.user_id === customerId);

    if (matchingCustomers.length === 0) return res.json({ message: 'No Stripe customer found for this user', synced: 0 });

    let syncedCount = 0;

    for (const customer of matchingCustomers) {
      const subscriptions = await stripe.subscriptions.list({ customer: customer.id, expand: ['data.items.data.price'] });

      for (const subscription of subscriptions.data) {
        const priceId = subscription.items.data[0]?.price?.id;
        const productId = subscription.items.data[0]?.price?.product;
        const amount = subscription.items.data[0]?.price?.unit_amount / 100;
        const currency = subscription.items.data[0]?.price?.currency?.toUpperCase() || 'USD';

        let subscriptionType = 'unknown';
        if (productId === 'prod_SbI1Lu7FWbybUO') subscriptionType = 'nutrition_training_once_month';
        else if (productId === 'prod_SbI1dssS5NElLZ') subscriptionType = 'nutrition_only';
        else if (productId === 'prod_SbI1AIv2A46oJ9') subscriptionType = 'nutrition_training';
        else if (productId === 'prod_SbI0A23T20wul3') subscriptionType = 'nutrition_only_2x_month';
        else if (isMembershipPrice(priceId, productId)) subscriptionType = 'membership';
        else if (isDigitalOnlyPlan(productId, priceId)) subscriptionType = 'digital_only';

        // Commitment period mapping
        const COMMITMENT_MONTHS_MAP = {
          'price_1Rg5R8HIeYfvCylDJ4Xfg5hr': 3, 'price_1Rg5R8HIeYfvCylDxX2PsOrR': 6,
          'price_1Rg5R6HIeYfvCylDcsV3T2Kr': 3, 'price_1Rg5R6HIeYfvCylDxuQODpK4': 6,
          'price_1Rg5R4HIeYfvCylDAshP6FOk': 3, 'price_1Rg5R4HIeYfvCylDy1OT1YJc': 6,
          'price_1Rg5QtHIeYfvCylDyXHY5X6G': 3, 'price_1Rg5QtHIeYfvCylDwr9v599a': 6,
        };

        const commitmentMonths = COMMITMENT_MONTHS_MAP[priceId] || null;
        const currentDate = new Date(subscription.current_period_start * 1000);
        let commitmentEndDate = null;

        if (commitmentMonths) {
          commitmentEndDate = new Date(currentDate);
          commitmentEndDate.setMonth(commitmentEndDate.getMonth() + commitmentMonths);
        }

        const finalAmount = isDigitalOnlyPlan(productId, priceId) ? getDigitalOnlyAmount(subscription) : amount;

        const { error: subscriptionError } = await clientDB.from('stripe_subscriptions').upsert([{
          user_id: customerId,
          stripe_customer_id: subscription.customer,
          stripe_subscription_id: subscription.id,
          stripe_product_id: productId,
          stripe_price_id: priceId,
          subscription_type: subscriptionType,
          status: subscription.status,
          current_period_start: new Date(subscription.current_period_start * 1000).toISOString(),
          current_period_end: new Date(subscription.current_period_end * 1000).toISOString(),
          cancel_at_period_end: subscription.cancel_at_period_end || false,
          amount_total: finalAmount,
          currency,
          commitment_months: commitmentMonths,
          commitment_end_date: commitmentEndDate ? commitmentEndDate.toISOString() : null,
          can_cancel: commitmentEndDate ? new Date() >= commitmentEndDate : true,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }], { onConflict: 'stripe_subscription_id', ignoreDuplicates: false });

        if (!subscriptionError) syncedCount++;
      }

      const sessions = await stripe.checkout.sessions.list({ customer: customer.id, limit: 10 });
      for (const session of sessions.data) {
        if (session.payment_status === 'paid') {
          const paymentData = {
            user_id: customerId,
            stripe_checkout_session_id: session.id,
            stripe_subscription_id: session.subscription,
            amount: session.amount_total ? session.amount_total / 100 : 0,
            currency: session.currency?.toUpperCase() || 'USD',
            status: 'succeeded',
            payment_method_type: session.payment_method_types?.[0] || 'card',
            created_at: new Date(session.created * 1000).toISOString(),
          };

          const { error: paymentError } = await clientDB.from('stripe_payments').upsert([paymentData], { onConflict: 'stripe_checkout_session_id', ignoreDuplicates: false });
          if (!paymentError) syncedCount++;
        }
      }
    }

    res.json({ message: `Successfully synced ${syncedCount} records to database`, synced: syncedCount });
  } catch (error) {
    console.error('❌ Error syncing to database:', error);
    res.status(500).json({ error: error.message || 'Failed to sync to database' });
  }
}

async function createCheckoutSession(req, res) {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const {
      priceId: rawPriceId,
      plan: rawPlan,
      priceIds = [],
      mode = 'subscription',
      promoCode,
      companyId,
      metadata: clientMeta = {},
    } = req.body || {};

    // The page was opened for one account and another one signed in since, in a second tab.
    if (req.body?.shown?.userId && req.body.shown.userId !== userId) {
      return res.status(409).json({ error: 'Signed in with another account', code: 'other_account' });
    }

    const requestedPlan = rawPlan === 'yearly' || rawPlan === 'monthly' ? rawPlan : null;
    let priceId = rawPriceId;
    let membershipPlan = null;
    let offer = null;
    // Free days for a user with no offer of their own: the paywall switch (one month by default).
    let trialDays = await defaultCardTrialDays(clientDB);
    let offerMeta = null;

    // A user whose company has its own offer gets the company prices instead of the
    // global membership. The server decides; the app only sends monthly / yearly.
    const companyOffer = await loadUserCompanyOffer(userId);
    const companyOfferPlan = companyOffer
      ? requestedPlan
        || offerPlanForPrice(companyOffer.offer, priceId)
        || membershipPlanKey(priceId)
        || (isMembershipPrice(priceId) ? 'monthly' : null)
      : null;

    if (companyOffer && companyOfferPlan) {
      membershipPlan = companyOfferPlan;
      priceId = companyOfferPlan === 'yearly' ? companyOffer.offer.yearlyPriceId : companyOffer.offer.monthlyPriceId;
      trialDays = companyOffer.offer.trialDays;
      offerMeta = offerSubscriptionMetadata(companyOffer.offer, companyOffer.companyId);
    } else if (requestedPlan || isMembershipPrice(priceId)) {
      offer = await getMembershipOffer();
      membershipPlan = requestedPlan
        || membershipPlanKey(priceId)
        || (priceId === offer.yearlyPriceId ? 'yearly' : 'monthly');
      priceId = membershipPlan === 'yearly' ? offer.yearlyPriceId : offer.monthlyPriceId;
    }
    if (!priceId) return res.status(400).json({ error: 'Price ID is required' });

    const allowedPrices = new Set([
      DIGITAL_ONLY_PRICE_ID,
      MEMBERSHIP_MONTHLY_PRICE_ID,
      MEMBERSHIP_YEARLY_PRICE_ID,
    ]);
    if (offer) {
      allowedPrices.add(offer.monthlyPriceId);
      allowedPrices.add(offer.yearlyPriceId);
    }
    if (offerMeta) allowedPrices.add(priceId);
    if (adminDB && companyId) {
      const { data: companyRow } = await adminDB.from('companies').select('config').eq('id', companyId).maybeSingle();
      const products = companyRow?.config?.pricing?.customProducts || [];
      products.forEach((product) => {
        if (product?.stripePriceId) allowedPrices.add(product.stripePriceId);
        if (product?.priceId) allowedPrices.add(product.priceId);
      });
    }

    const requestedPrices = [priceId, ...(Array.isArray(priceIds) ? priceIds : [])].filter(Boolean);
    const uniquePrices = [...new Set(requestedPrices)];
    const disallowed = uniquePrices.filter((id) => !allowedPrices.has(id));
    if (disallowed.length > 0) {
      return res.status(400).json({ error: 'One or more price IDs are not allowed' });
    }

    const customerEmail = req.authUser?.email || req.clientRecord?.email || null;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.replace(/\/$/, '') : null;
    const returnToApp = req.body?.returnToApp === true;
    // The website's plans page: come back to it either way, so it can confirm or offer the plans again.
    const returnToPlans = !returnToApp && req.body?.returnTo === 'plans';
    const plansUrl = `${origin || 'https://betterchoice.one'}/plans`;
    const successUrl = returnToApp
      ? 'betterchoicemobile://onboarding?checkout=success&session_id={CHECKOUT_SESSION_ID}'
      : returnToPlans
      ? `${plansUrl}?session_id={CHECKOUT_SESSION_ID}`
      : origin
        ? `${origin}/payment-success?session_id={CHECKOUT_SESSION_ID}`
        : 'https://betterchoice.one/payment-success?session_id={CHECKOUT_SESSION_ID}';
    const cancelUrl = returnToApp
      ? 'betterchoicemobile://onboarding?checkout=cancel'
      : returnToPlans
      ? `${plansUrl}?checkout=cancel`
      : origin
        ? `${origin}/profile?onboarding=payment`
        : 'https://betterchoice.one/payment-cancel';

    const safeMeta = {};
    if (clientMeta && typeof clientMeta === 'object') {
      if (clientMeta.from === 'onboarding_upsell' || clientMeta.from === 'onboarding_commerce') {
        safeMeta.from = clientMeta.from;
      }
      if (companyId) safeMeta.company_id = String(companyId);
    }

    const lineItems = uniquePrices.map((id) =>
      id === DIGITAL_ONLY_PRICE_ID ? { price: id } : { price: id, quantity: 1 }
    );

    const sessionConfig = {
      payment_method_types: ['card'],
      line_items: lineItems,
      mode,
      success_url: successUrl,
      cancel_url: cancelUrl,
      client_reference_id: userId,
      metadata: { priceId, user_id: userId, ...safeMeta },
      allow_promotion_codes: true,
    };
    // The app and the website's plans page show prices in US dollars, so checkout stays in US
    // dollars too: one currency from the plans to the payment page.
    if (returnToApp || returnToPlans) sessionConfig.adaptive_pricing = { enabled: false };

    if (promoCode && typeof promoCode === 'string' && promoCode.trim()) {
      try {
        const promoLookup = await stripe.promotionCodes.list({ code: promoCode.trim().toUpperCase(), active: true, limit: 1 });
        const stripePromoCode = promoLookup?.data?.[0];
        if (stripePromoCode?.id) {
          sessionConfig.discounts = [{ promotion_code: stripePromoCode.id }];
          delete sessionConfig.allow_promotion_codes;
          sessionConfig.metadata.promo_code = promoCode.trim().toUpperCase();
        }
      } catch (promoLookupError) {
        console.warn('⚠️ Failed to lookup/apply Stripe promo code:', promoLookupError?.message);
      }
      // The plans page promised this discount: never go on to the full price without a word.
      if (returnToPlans && !sessionConfig.discounts) {
        return res.status(400).json({ error: 'The discount is not available', code: 'discount_unavailable' });
      }
    }

    let customerIds = [];
    try {
      const customers = await stripe.customers.list({ email: customerEmail || undefined, limit: 20 });
      const existingCustomer =
        customers.data.find((c) => c.metadata?.user_id === userId) ||
        (customerEmail ? customers.data.find((c) => c.email === customerEmail) : null);
      if (existingCustomer) {
        sessionConfig.customer = existingCustomer.id;
        if (!existingCustomer.metadata?.user_id) {
          await stripe.customers.update(existingCustomer.id, { metadata: { ...existingCustomer.metadata, user_id: userId } });
        }
      } else if (customerEmail) {
        // The key gives two requests at the same moment one customer, so each sees the other's
        // checkout. It changes every ten minutes: Stripe repeats a failed answer for the same key.
        const customer = await stripe.customers.create(
          { email: customerEmail, metadata: { user_id: userId } },
          { idempotencyKey: `customer-${userId}-${customerEmail}-${Math.floor(Date.now() / 600_000)}` },
        );
        sessionConfig.customer = customer.id;
      }
      if (membershipPlan) {
        const sameEmail = customerEmail ? customers.data.filter((c) => c.email === customerEmail) : [];
        customerIds = await stripeCustomerIds(userId, sessionConfig.customer, sameEmail);
      }
    } catch (customerError) {
      // Without the customer we cannot see a plan they already have: sell nothing.
      if (membershipPlan) throw customerError;
      console.error('Error handling customer:', customerError);
      if (customerEmail) sessionConfig.customer_email = customerEmail;
    }

    // Never sell a second membership to someone who already has one.
    if (membershipPlan) {
      // First the open payment pages, then the plans: one paid in between shows up as a plan.
      const older = await openCheckouts(userId, customerIds);
      let live = await findLiveMembership(userId, customerIds);
      if (!live && older.length) {
        // Close older unpaid checkouts, so two open payment pages cannot both be paid. One may be
        // getting paid right now, so look again after closing them.
        const closeError = await closeCheckouts(older).then(() => null, (err) => err);
        live = await findLiveMembership(userId, customerIds);
        // Another request may have closed them first: only a page that is still open is a problem.
        if (!live && closeError) {
          const ids = new Set(older.map((s) => s.id));
          if ((await openCheckouts(userId, customerIds)).some((s) => ids.has(s.id))) throw closeError;
        }
      }
      if (live) {
        // Paid, but our own record is missing or old: save it now, so the account opens.
        try {
          await saveMembership(live, userId);
        } catch (saveError) {
          console.error('Could not save the live membership:', saveError);
        }
        return res.status(409).json({ error: 'You already have a subscription', code: 'already_subscribed' });
      }
    }

    const boundMeta = { user_id: userId, price_id: priceId, created_at: new Date().toISOString(), ...safeMeta, ...(offerMeta || {}) };
    if (offerMeta) sessionConfig.metadata = { ...sessionConfig.metadata, offer_company_id: offerMeta.offer_company_id };
    if (!membershipPlan) membershipPlan = membershipPlanKey(priceId);
    if (membershipPlan) {
      // Trial length is a server constant. Ignore any trial value sent by the app.
      boundMeta.plan = membershipPlan;
      boundMeta.from = 'onboarding_commerce';
      sessionConfig.metadata = { ...sessionConfig.metadata, plan: membershipPlan, from: 'onboarding_commerce' };
      sessionConfig.payment_method_collection = 'always';
    }
    // A free-month user already had their trial: no Stripe trial on top of it. If they
    // pay before the free month ends, the first charge waits for its last day.
    const freeMonthRow = membershipPlan ? await loadFreeMonthRow(userId, { strict: true }) : null;
    // The free days are for a first subscription; someone coming back is charged at once.
    const returning = membershipPlan && !freeMonthRow && trialDays > 0 ? await hadSubscriptionBefore(userId) : false;
    if (returning) {
      trialDays = 0;
      boundMeta.returning_subscriber = 'true';
      // The earned-free-month reward extends the first trial; there is none here.
      delete boundMeta.offer_active_days_needed;
      delete boundMeta.offer_window_days;
      delete boundMeta.offer_extra_days;
    }
    if (mode === 'subscription') {
      sessionConfig.subscription_data = { metadata: boundMeta };
      const freeMonthTrialEnd = freeMonthRow ? freeMonthCheckoutTrialEnd(freeMonthRow) : null;
      if (freeMonthRow) {
        boundMeta.from_free_month = 'true';
        // The earned-free-month reward is for the card trial, not on top of the free month.
        delete boundMeta.offer_active_days_needed;
        delete boundMeta.offer_window_days;
        delete boundMeta.offer_extra_days;
        if (freeMonthTrialEnd) {
          sessionConfig.subscription_data.trial_end = freeMonthTrialEnd;
          sessionConfig.subscription_data.trial_settings = {
            end_behavior: { missing_payment_method: 'cancel' },
          };
        }
      } else if (membershipPlan && trialDays > 0) {
        sessionConfig.subscription_data.trial_period_days = trialDays;
        sessionConfig.subscription_data.trial_settings = {
          end_behavior: { missing_payment_method: 'cancel' },
        };
      }
    } else if (mode === 'payment') {
      sessionConfig.payment_intent_data = { metadata: boundMeta };
    }

    // The page says what it showed. If the price or the free days changed since, or could not be
    // read just now, show the new deal before anyone pays.
    const shown = membershipPlan ? req.body?.shown : null;
    if (shown) {
      const yearly = membershipPlan === 'yearly';
      const dollars = offerMeta
        ? (yearly ? companyOffer.offer.yearlyDollars : companyOffer.offer.monthlyDollars)
        : (yearly ? offer?.yearlyCents : offer?.monthlyCents) / 100;
      const { trial_end: trialEnd, trial_period_days: freeDays } = sessionConfig.subscription_data || {};
      // A free month ends on a known day. Other free days start at checkout, so their number counts:
      // the clock of the person's own device can be wrong.
      const sameDate = trialEnd
        ? Math.abs(new Date(shown.firstChargeAt || 0).getTime() - trialEnd * 1000) < 86_400_000
        : Number(shown.trialDays || 0) === Number(freeDays || 0);
      if (Number(shown.dollars) !== dollars || !sameDate) {
        return res.status(409).json({ error: 'The price or the date changed', code: 'offer_changed' });
      }
    }

    let session = await stripe.checkout.sessions.create(sessionConfig);
    if (membershipPlan) {
      // Two taps or two tabs at the same moment: only the newest payment page stays open.
      try {
        const [newest, ...rest] = await openCheckouts(userId, customerIds);
        if (newest?.url && newest.id !== session.id) {
          const same = newest.success_url === successUrl
            && newest.metadata?.plan === membershipPlan
            && (newest.metadata?.promo_code || '') === (sessionConfig.metadata.promo_code || '');
          session = same ? newest : null;
        }
        await closeCheckouts(rest);
      } catch (closeError) {
        console.warn('Could not close a checkout opened at the same moment', closeError.message);
      }
    }
    // A newer request chose something else: never send this one to that payment.
    if (!session) return res.status(409).json({ error: 'Another payment page was just opened', code: 'checkout_replaced' });
    res.json({ sessionId: session.id, url: session.url });
  } catch (error) {
    console.error('Error creating checkout session:', error);
    res.status(500).json({ error: error.message || 'Failed to create checkout session' });
  }
}

async function getCheckoutSession(req, res) {
  try {
    const session = await stripe.checkout.sessions.retrieve(req.params.sessionId, { expand: ['line_items', 'customer', 'subscription'] });
    res.json(session);
  } catch (error) {
    console.error('Error retrieving checkout session:', error);
    res.status(500).json({ error: error.message || 'Failed to retrieve checkout session' });
  }
}

async function createPaymentIntent(req, res) {
  try {
    const { amount, currency = 'usd', customerId, metadata = {} } = req.body;
    if (!amount || amount < 50) return res.status(400).json({ error: 'Amount must be at least 50 cents' });

    const paymentIntentConfig = {
      amount: Math.round(amount),
      currency: currency.toLowerCase(),
      automatic_payment_methods: { enabled: true },
      metadata: { ...metadata, created_at: new Date().toISOString() },
    };

    if (customerId) {
      const customers = await stripe.customers.list({ limit: 100 });
      const existingCustomer = customers.data.find(c => c.metadata?.user_id === customerId);
      if (existingCustomer) paymentIntentConfig.customer = existingCustomer.id;
    }

    const paymentIntent = await stripe.paymentIntents.create(paymentIntentConfig);
    res.json({ clientSecret: paymentIntent.client_secret, id: paymentIntent.id });
  } catch (error) {
    console.error('Error creating payment intent:', error);
    res.status(500).json({ error: error.message || 'Failed to create payment intent' });
  }
}

async function validateAccessCode(req, res) {
  try {
    const { code, user_id, user_code } = req.body || {};
    if (!code || typeof code !== 'string') return res.status(400).json({ valid: false, error: 'Code is required' });
    if (!adminDB) return res.status(500).json({ valid: false, error: 'Chat database not configured' });

    const normalizedCode = code.trim().toUpperCase();
    const nowIso = new Date().toISOString();

    const { data: accessCode, error: codeError } = await adminDB.from('onboarding_access_codes').select('*').eq('code', normalizedCode).eq('is_active', true).maybeSingle();
    if (codeError) return res.status(500).json({ valid: false, error: 'Failed to validate code' });
    if (!accessCode) return res.status(404).json({ valid: false, error: 'Code is invalid or unavailable' });

    const now = new Date(nowIso);
    if (accessCode.valid_from && new Date(accessCode.valid_from) > now) return res.status(400).json({ valid: false, error: 'Code is not active yet' });
    if (accessCode.valid_until && new Date(accessCode.valid_until) < now) return res.status(400).json({ valid: false, error: 'Code has expired' });

    const usedCount = Number(accessCode.used_count || 0);
    const maxUses = accessCode.max_uses == null ? null : Number(accessCode.max_uses);
    if (maxUses != null && usedCount >= maxUses) return res.status(400).json({ valid: false, error: 'Code usage limit reached' });

    const updates = { used_count: usedCount + 1, last_used_at: nowIso, updated_at: nowIso };

    let resolvedUserCode = user_code || null;
    if (!resolvedUserCode && user_id) {
      const { data: clientData } = await clientDB.from('clients').select('user_code').eq('user_id', user_id).maybeSingle();
      resolvedUserCode = clientData?.user_code || null;
    }
    if (resolvedUserCode) {
      const { data: chatUserData } = await adminDB.from('chat_users').select('id').eq('user_code', resolvedUserCode).maybeSingle();
      if (chatUserData?.id) updates.last_used_by_user_id = chatUserData.id;
    }

    const { error: updateError } = await adminDB.from('onboarding_access_codes').update(updates).eq('id', accessCode.id);
    if (updateError) return res.status(500).json({ valid: false, error: 'Failed to apply code usage' });

    return res.json({ valid: true, code: normalizedCode, message: 'Code validated successfully' });
  } catch (error) {
    console.error('❌ Error in validate-access-code:', error);
    return res.status(500).json({ valid: false, error: 'Internal server error', message: error.message });
  }
}

async function getSubscriptions(req, res) {
  try {
    const { customerId } = req.query;
    if (!customerId) return res.status(400).json({ error: 'Customer ID is required' });

    const customers = await stripe.customers.list({ limit: 100 });
    const matchingCustomers = customers.data.filter(c => c.metadata?.user_id === customerId);
    if (matchingCustomers.length === 0) return res.json({ subscriptions: [] });

    let allSubscriptions = [];
    for (const customer of matchingCustomers) {
      const subscriptions = await stripe.subscriptions.list({ customer: customer.id, expand: ['data.items.data.price', 'data.latest_invoice'] });
      allSubscriptions = allSubscriptions.concat(subscriptions.data);
    }

    res.json({ subscriptions: allSubscriptions });
  } catch (error) {
    console.error('Error retrieving subscriptions:', error);
    res.status(500).json({ error: error.message || 'Failed to retrieve subscriptions' });
  }
}

async function _removeUserFromStripeUsageLog(userId) {
  if (!userId) return;
  try {
    const { data: client } = await clientDB.from('clients').select('user_code').eq('user_id', userId).maybeSingle();
    const userCode = client?.user_code;
    if (!userCode) return;
    const { error } = await clientDB.from('stripe_usage_log').delete().eq('user_code', userCode);
    if (error) console.warn('⚠️ stripe_usage_log delete failed:', error.message);
    else console.log('✅ Removed stripe_usage_log row for user_code:', userCode);
  } catch (e) {
    console.warn('⚠️ removeUserFromStripeUsageLog:', e.message);
  }
}

async function cancelSubscription(req, res) {
  try {
    const { subscriptionId } = req.params;
    const { cancelAtPeriodEnd = true } = req.body;

    const subscription = cancelAtPeriodEnd
      ? await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true })
      : await stripe.subscriptions.cancel(subscriptionId);

    const userId = subscription.metadata?.user_id;
    if (!userId) {
      const { data: row } = await clientDB.from('stripe_subscriptions').select('user_id').eq('stripe_subscription_id', subscriptionId).maybeSingle();
      if (row?.user_id) await _removeUserFromStripeUsageLog(row.user_id);
    } else {
      await _removeUserFromStripeUsageLog(userId);
    }

    res.json(subscription);
  } catch (error) {
    console.error('Error canceling subscription:', error);
    res.status(500).json({ error: error.message || 'Failed to cancel subscription' });
  }
}

async function reactivateSubscription(req, res) {
  try {
    const subscription = await stripe.subscriptions.update(req.params.subscriptionId, { cancel_at_period_end: false });
    res.json(subscription);
  } catch (error) {
    console.error('Error reactivating subscription:', error);
    res.status(500).json({ error: error.message || 'Failed to reactivate subscription' });
  }
}

async function updatePaymentMethod(req, res) {
  try {
    const { subscriptionId } = req.params;
    const { paymentMethodId } = req.body;
    if (!paymentMethodId) return res.status(400).json({ error: 'Payment method ID is required' });

    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    await stripe.customers.update(subscription.customer, { invoice_settings: { default_payment_method: paymentMethodId } });
    const updatedSubscription = await stripe.subscriptions.update(subscriptionId, { default_payment_method: paymentMethodId });
    res.json(updatedSubscription);
  } catch (error) {
    console.error('Error updating payment method:', error);
    res.status(500).json({ error: error.message || 'Failed to update payment method' });
  }
}

async function processCheckoutSession(req, res) {
  try {
    const { sessionId } = req.body;
    if (!sessionId) return res.status(400).json({ error: 'Session ID is required' });

    const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['subscription', 'line_items'] });
    const subscriptionRef = session.subscription;
    const subscriptionId = typeof subscriptionRef === 'string' ? subscriptionRef : subscriptionRef?.id || null;
    // A 30-day trial completes Checkout with no charge. payment_status is then "no_payment_required".
    const checkoutFinished = session.status === 'complete' && (
      session.payment_status === 'paid' ||
      session.payment_status === 'no_payment_required' ||
      Boolean(subscriptionId)
    );

    if (checkoutFinished) {
      await handleCheckoutCompleted(session, { clientDB });

      if (subscriptionId) {
        const subscription = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['items.data.price'] });
        const { sendWhatsAppWelcomeByUserId } = require('../../services/whatsapp.service');
        // The owner is whoever the checkout was opened for, never the person asking.
        if (subscription.metadata?.user_id && LIVE_SUBSCRIPTION_STATUSES.has(subscription.status)) {
          await saveMembership(subscription, subscription.metadata.user_id);
        } else {
          await handleSubscriptionCreated(subscription, { clientDB, adminDB, sendWhatsAppWelcomeByUserId });
        }
      }

      res.json({
        success: true,
        // An old link to a plan that has ended since.
        ended: typeof subscriptionRef === 'object' && ['canceled', 'incomplete_expired'].includes(subscriptionRef?.status),
        mine: !session.metadata?.user_id || session.metadata.user_id === req.userId,
        message: 'Checkout session processed successfully',
        sessionId: session.id,
        subscriptionId,
        subscriptionStatus: typeof subscriptionRef === 'object' ? subscriptionRef?.status || null : null,
      });
    } else {
      res.json({ success: false, message: 'Payment not completed', paymentStatus: session.payment_status });
    }
  } catch (error) {
    console.error('❌ Error processing checkout session:', error);
    res.status(500).json({ error: error.message || 'Failed to process checkout session' });
  }
}

async function findCurrentSubscription(userId) {
  const { data, error } = await clientDB
    .from('stripe_subscriptions')
    .select('stripe_subscription_id, stripe_customer_id, stripe_price_id, subscription_type, status, cancel_at_period_end, current_period_end, created_at')
    .eq('user_id', userId)
    .in('status', ['trialing', 'active', 'past_due'])
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0] || null;
}

async function presentSubscription(row) {
  if (!row) return null;
  let yearlyId = MEMBERSHIP_YEARLY_PRICE_ID;
  let monthlyId = MEMBERSHIP_MONTHLY_PRICE_ID;
  try {
    const offer = await getMembershipOffer();
    yearlyId = offer.yearlyPriceId;
    monthlyId = offer.monthlyPriceId;
  } catch (err) {
    console.warn('Could not load live membership prices for plan label', err.message);
  }
  let plan = null;
  if (row.stripe_price_id === yearlyId || row.stripe_price_id === MEMBERSHIP_YEARLY_PRICE_ID) plan = 'yearly';
  else if (row.stripe_price_id === monthlyId || row.stripe_price_id === MEMBERSHIP_MONTHLY_PRICE_ID) plan = 'monthly';
  else if (row.stripe_price_id) {
    try {
      const price = await stripe.prices.retrieve(row.stripe_price_id);
      if (price.recurring?.interval === 'year') plan = 'yearly';
      else if (price.recurring?.interval === 'month') plan = 'monthly';
    } catch {
      plan = null;
    }
  }
  return {
    status: row.status,
    plan,
    cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
    currentPeriodEnd: row.current_period_end || null,
  };
}

// Progress toward the earned free month for company-offer subscriptions, or null.
async function loadOfferProgress(userId, row) {
  if (row?.subscription_type !== COMPANY_OFFER_SUBSCRIPTION_TYPE || !row.stripe_subscription_id) return null;
  try {
    const subscription = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    const { data: client } = await clientDB.from('clients').select('user_code').eq('user_id', userId).maybeSingle();
    let usageRow = null;
    if (client?.user_code) {
      const { data } = await clientDB
        .from('stripe_usage_log')
        .select('quantity, period_ends_at')
        .eq('user_code', client.user_code)
        .maybeSingle();
      usageRow = data || null;
    }
    return buildOfferProgress(subscription, usageRow);
  } catch (err) {
    console.warn('Could not load offer progress', err.message);
    return null;
  }
}

async function getMembershipPrices(req, res) {
  try {
    const companyOffer = await loadUserCompanyOffer(req.userId);
    const freeMonthRow = await loadFreeMonthRow(req.userId);
    // Free-month users see when they would be charged, not another trial.
    const freeMonthOverride = freeMonthRow 
      ? {
          trialDays: freeMonthTrialDays(freeMonthRow),
          firstChargeAt: freeMonthFirstChargeAt(freeMonthRow),
          earnedFreeMonth: null,
        }
      : {};
    // Someone who subscribed before sees a charge today, the same as checkout will do.
    const returningOverride =
      !freeMonthRow && (await hadSubscriptionBefore(req.userId)) ? { trialDays: 0, earnedFreeMonth: null } : {};
    if (companyOffer) {
      return res.json({
        ...toPublicCompanyOffer(companyOffer.offer, companyOffer.companyName),
        ...returningOverride,
        ...freeMonthOverride,
      });
    }
    const offer = await getMembershipOffer();
    res.json({
      ...toPublicOffer(offer),
      trialDays: await defaultCardTrialDays(clientDB),
      earnedFreeMonth: null,
      companyName: null,
      ...returningOverride,
      ...freeMonthOverride,
    });
  } catch (error) {
    console.error('Error loading membership prices:', error);
    res.status(500).json({ error: error.message || 'Failed to load prices' });
  }
}

async function getMySubscription(req, res) {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const row = await findCurrentSubscription(userId);
    const subscription = await presentSubscription(row);
    if (subscription) subscription.offerProgress = await loadOfferProgress(userId, row);
    res.json({ subscription });
  } catch (error) {
    console.error('Error loading subscription:', error);
    res.status(500).json({ error: error.message || 'Failed to load subscription' });
  }
}

async function cancelMySubscription(req, res) {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const row = await findCurrentSubscription(userId);
    if (!row?.stripe_subscription_id) {
      return res.status(404).json({ error: 'No subscription' });
    }

    if (!row.cancel_at_period_end) {
      await stripe.subscriptions.update(row.stripe_subscription_id, { cancel_at_period_end: true });
      const { error } = await clientDB
        .from('stripe_subscriptions')
        .update({ cancel_at_period_end: true, updated_at: new Date().toISOString() })
        .eq('stripe_subscription_id', row.stripe_subscription_id);
      if (error) console.error('Error marking subscription cancel_at_period_end:', error);
    }

    res.json({
      subscription: await presentSubscription({ ...row, cancel_at_period_end: true }),
    });
  } catch (error) {
    console.error('Error canceling subscription:', error);
    res.status(500).json({ error: error.message || 'Failed to cancel subscription' });
  }
}

async function createPortalSession(req, res) {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    // The customer that holds the plan first: one person can have more than one.
    let customerId = (await findCurrentSubscription(userId))?.stripe_customer_id;
    if (!customerId) {
      const customers = await stripe.customers.search({ query: `metadata['user_id']:'${userId}'`, limit: 1 });
      customerId = customers.data[0]?.id;
    }
    if (!customerId) return res.status(404).json({ error: 'No billing account yet' });

    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: 'https://betterchoice.one/account',
      configuration: MEMBERSHIP_PORTAL_CONFIGURATION_ID,
    });
    res.json({ url: session.url });
  } catch (error) {
    console.error('Error creating portal session:', error);
    res.status(500).json({ error: error.message || 'Failed to open billing portal' });
  }
}

module.exports = {
  getExchangeRates, checkCommitmentPeriods, syncToDatabase,
  createCheckoutSession, getCheckoutSession, createPaymentIntent,
  validateAccessCode, getSubscriptions, cancelSubscription,
  reactivateSubscription, updatePaymentMethod, processCheckoutSession,
  createPortalSession, getMySubscription, cancelMySubscription, getMembershipPrices,
};
