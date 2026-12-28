// Run: node --test tests/paywallFlow.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  getUserPaywallFlow,
  freeMonthState,
  freeMonthCheckoutTrialEnd,
  expireFreeMonths,
} = require('../services/paywall-flow');

const DAY = 86_400_000;
const NOW = new Date('2026-10-18T10:00:00Z');

// ── In-memory Supabase stand-in (eq / is / lte filters, select / update / insert) ──

function fakeDB(tables) {
  const from = (table) => {
    const q = { op: 'select', filters: [], payload: null, returnRows: false };
    const rows = () => (tables[table] ||= []);
    const matches = (row) => q.filters.every((f) => f(row));
    const run = () => {
      if (q.op === 'insert') {
        const inserted = q.payload.map((r) => ({ ...r }));
        rows().push(...inserted);
        return { data: inserted, error: null };
      }
      const hit = rows().filter(matches);
      if (q.op === 'update') {
        hit.forEach((r) => Object.assign(r, q.payload));
        return { data: q.returnRows ? hit.map((r) => ({ ...r })) : null, error: null };
      }
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const b = {
      select() { if (q.op !== 'select') q.returnRows = true; return b; },
      update(patch) { q.op = 'update'; q.payload = patch; return b; },
      insert(list) { q.op = 'insert'; q.payload = list; return b; },
      delete() { q.op = 'delete'; return b; },
      eq(col, val) { q.filters.push((r) => r[col] === val); return b; },
      is(col, val) { q.filters.push((r) => (r[col] ?? null) === val); return b; },
      lte(col, val) { q.filters.push((r) => r[col] != null && r[col] <= val); return b; },
      gte(col, val) { q.filters.push((r) => r[col] != null && r[col] >= val); return b; },
      in(col, vals) { q.filters.push((r) => vals.includes(r[col])); return b; },
      limit() { return b; },
      order() { return b; },
      async maybeSingle() { const { data } = run(); return { data: data?.[0] || null, error: null }; },
      async single() { const { data } = run(); return { data: data?.[0] || null, error: null }; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return b;
  };
  return { from, tables };
}

const switchOn = (flow, days = 30) => [{ id: 1, active_flow: flow, free_month_days: days }];

// ── the switch ────────────────────────────────────────────────────────────────

test('getUserPaywallFlow follows the switch for normal signups', async () => {
  const free = await getUserPaywallFlow('u1', { clientDB: fakeDB({ paywall_settings: switchOn('free_month', 14) }) });
  assert.deepEqual(free, { flow: 'free_month', trialDays: 14, reminderDays: [7, 3, 1, 0] });

  const card = await getUserPaywallFlow('u1', { clientDB: fakeDB({ paywall_settings: switchOn('card_trial') }) });
  assert.deepEqual(card, { flow: 'card_trial', trialDays: 30, reminderDays: [] });
});

test('card first: the free days come from card_trial_days, one month when it is not set', async () => {
  const row = (extra) => [{ id: 1, active_flow: 'card_trial', free_month_days: 30, ...extra }];
  const flowFor = (extra) => getUserPaywallFlow('u1', { clientDB: fakeDB({ paywall_settings: row(extra) }) });

  assert.equal((await flowFor({ card_trial_days: 14 })).trialDays, 14);
  assert.equal((await flowFor({ card_trial_days: 0 })).trialDays, 0);
  assert.equal((await flowFor({ card_trial_days: 9999 })).trialDays, 30);
  assert.equal((await flowFor({ card_trial_days: null })).trialDays, 30);
  assert.equal((await flowFor({})).trialDays, 30);
});

test('card first: company users without an offer of their own get the same free days', async () => {
  const flow = await getUserPaywallFlow('u1', {
    clientDB: fakeDB({ paywall_settings: [{ id: 1, active_flow: 'card_trial', card_trial_days: 30 }] }),
    resolveUserCompany: async () => ({ companyId: 'c1' }),
  });
  assert.deepEqual(flow, { flow: 'card_trial', trialDays: 30, reminderDays: [] });
});

test('a preset free month follows the switch: a card trial when the card comes first', async () => {
  const preset = { id: 'standard', trial_type: 'free_month', trial_days: 30 };
  const flowFor = (activeFlow) =>
    getUserPaywallFlow('u1', {
      clientDB: fakeDB({ paywall_settings: switchOn(activeFlow) }),
      resolveUserCompany: async () => ({ companyId: 'c1', dietitian: { preset } }),
    });

  assert.deepEqual(await flowFor('card_trial'), { flow: 'card_trial', trialDays: 30, reminderDays: [] });
  assert.deepEqual(await flowFor('free_month'), { flow: 'free_month', trialDays: 30, reminderDays: [7, 3, 1, 0] });
});

test('preset trials set by the dietitian stay as they are under card first', async () => {
  const flowFor = (preset) =>
    getUserPaywallFlow('u1', {
      clientDB: fakeDB({ paywall_settings: switchOn('card_trial') }),
      resolveUserCompany: async () => ({ companyId: 'c1', dietitian: { preset } }),
    });

  assert.equal((await flowFor({ id: 'p', trial_type: 'card_trial', trial_days: 14 })).trialDays, 14);
  assert.deepEqual(await flowFor({ id: 'p', trial_type: 'none', trial_days: 0 }), { flow: 'card_trial', trialDays: 0, reminderDays: [] });
});

test('company / invite-link users always get the card trial with their company pricing', async () => {
  const flow = await getUserPaywallFlow('u1', {
    clientDB: fakeDB({ paywall_settings: switchOn('free_month') }),
    resolveUserCompany: async () => ({ companyId: 'c1' }),
  });
  assert.equal(flow.flow, 'card_trial');
});

test('normal signups (put under the BetterChoice company) follow the switch', async () => {
  const { BETTERCHOICE_COMPANY_ID } = require('../utils/constants');
  const flow = await getUserPaywallFlow('u1', {
    clientDB: fakeDB({ paywall_settings: switchOn('free_month') }),
    resolveUserCompany: async () => ({ companyId: BETTERCHOICE_COMPANY_ID, companyName: 'BetterChoice' }),
  });
  assert.equal(flow.flow, 'free_month');
  assert.equal(flow.trialDays, 30);
});

test('getUserPaywallFlow falls back to the card trial until the table exists', async () => {
  const missing = {
    from: () => {
      const b = {
        select: () => b, eq: () => b,
        maybeSingle: async () => ({ data: null, error: { code: '42P01', message: 'relation does not exist' } }),
      };
      return b;
    },
  };
  assert.equal((await getUserPaywallFlow('u1', { clientDB: missing })).flow, 'card_trial');
  assert.equal((await getUserPaywallFlow('u1', { clientDB: fakeDB({ paywall_settings: [] }) })).flow, 'card_trial');
});

// ── free month state / checkout trial end ──────────────────────────────────────

const onFreeMonth = (endsInMs, status = 'trialing') => ({
  subscription_type: 'free_month',
  subscription_status: status,
  subscription_expires_at: new Date(NOW.getTime() + endsInMs).toISOString(),
});

test('freeMonthState reports days left and expiry', () => {
  assert.deepEqual(freeMonthState(onFreeMonth(10 * DAY), NOW), {
    trialEndsAt: new Date(NOW.getTime() + 10 * DAY).toISOString(),
    daysLeft: 10,
    expired: false,
  });
  assert.equal(freeMonthState(onFreeMonth(-1000), NOW).expired, true);
  assert.equal(freeMonthState(onFreeMonth(-1000), NOW).daysLeft, 0);
  assert.equal(freeMonthState(onFreeMonth(5 * DAY, 'trial_expired'), NOW).expired, true);
  assert.equal(freeMonthState({ subscription_type: 'membership', subscription_expires_at: NOW.toISOString() }, NOW), null);
});

test('freeMonthCheckoutTrialEnd waits for the free month end, or charges now near the end', () => {
  const end = NOW.getTime() + 10 * DAY;
  assert.equal(freeMonthCheckoutTrialEnd(onFreeMonth(10 * DAY), NOW), Math.floor(end / 1000));
  assert.equal(freeMonthCheckoutTrialEnd(onFreeMonth(DAY), NOW), null); // under Stripe's 48h minimum
  assert.equal(freeMonthCheckoutTrialEnd(onFreeMonth(-DAY), NOW), null);
});

test('expireFreeMonths ends only free months whose date passed, in both databases', async () => {
  const past = new Date(NOW.getTime() - DAY).toISOString();
  const future = new Date(NOW.getTime() + DAY).toISOString();
  const clientDB = fakeDB({
    clients: [
      { user_id: 'u1', user_code: 'A', subscription_type: 'free_month', subscription_status: 'trialing', subscription_expires_at: past },
      { user_id: 'u2', user_code: 'B', subscription_type: 'free_month', subscription_status: 'trialing', subscription_expires_at: future },
      { user_id: 'u3', user_code: 'C', subscription_type: 'membership', subscription_status: 'trialing', subscription_expires_at: past },
    ],
  });
  const adminDB = fakeDB({
    chat_users: [
      { user_code: 'A', subscription_type: 'free_month', subscription_status: 'trialing' },
      { user_code: 'B', subscription_type: 'free_month', subscription_status: 'trialing' },
    ],
  });
  assert.equal(await expireFreeMonths({ clientDB, adminDB }, NOW), 1);
  assert.deepEqual(clientDB.tables.clients.map((r) => r.subscription_status), ['trial_expired', 'trialing', 'trialing']);
  assert.deepEqual(adminDB.tables.chat_users.map((r) => r.subscription_status), ['trial_expired', 'trialing']);
});

// ── onboarding service: grantFreeMonth and status ─────────────────────────────

function stubModule(relPath, exportsValue) {
  const full = require.resolve(path.join(__dirname, '..', relPath));
  require.cache[full] = { id: full, filename: full, loaded: true, exports: exportsValue };
}

const welcomes = [];

function loadOnboardingService() {
  stubModule('services/ai.service.js', { createAndSaveOnboardingMealPlanForUser: async () => {} });
  stubModule('services/whatsapp.service.js', {
    sendWhatsAppWelcomeByUserId: async (userId) => { welcomes.push(userId); return { success: true }; },
  });
  const p = require.resolve('../modules/onboarding/onboarding.service');
  delete require.cache[p];
  return require(p);
}

function onboardingDBs({ flow = 'free_month', client = {} } = {}) {
  const clientDB = fakeDB({
    clients: [{ user_id: 'u1', user_code: 'A', email: 'a@b.c', onboarding_completed: false, app_trial_started_at: null, ...client }],
    paywall_settings: switchOn(flow),
    client_meal_plans: [],
    companies: [],
  });
  const adminDB = fakeDB({ chat_users: [{ id: 1, user_code: 'A' }], companies: [], profiles: [] });
  return { clientDB, adminDB };
}

test('grantFreeMonth starts a 30-day free month once and never extends it', async () => {
  const svc = loadOnboardingService();
  const dbs = onboardingDBs();
  const status = await svc.grantFreeMonth('u1', dbs);

  const client = dbs.clientDB.tables.clients[0];
  assert.equal(client.subscription_type, 'free_month');
  assert.equal(client.subscription_status, 'trialing');
  assert.ok(client.app_trial_started_at);
  assert.equal(dbs.adminDB.tables.chat_users[0].subscription_type, 'free_month');
  assert.equal(status.subscriptionStatus, 'trialing');
  assert.ok(status.freeMonth.daysLeft >= 29 && status.freeMonth.daysLeft <= 30);

  assert.equal(client.onboarding_completed, true);
  assert.equal(dbs.adminDB.tables.chat_users[0].onboarding_done, true);

  const firstEnd = client.subscription_expires_at;
  await svc.grantFreeMonth('u1', dbs);
  assert.equal(dbs.clientDB.tables.clients[0].subscription_expires_at, firstEnd);
  await new Promise((r) => setImmediate(r));
  assert.equal(welcomes.filter((u) => u === 'u1').length, 1);
});

test('grantFreeMonth is refused when the user\'s flow is the card trial', async () => {
  const svc = loadOnboardingService();
  const dbs = onboardingDBs({ flow: 'card_trial' });
  await assert.rejects(() => svc.grantFreeMonth('u1', dbs), (err) => err.status === 403);
  assert.equal(dbs.clientDB.tables.clients[0].subscription_type, undefined);
});

test('a user who already used the free month cannot start another one', async () => {
  const svc = loadOnboardingService();
  const dbs = onboardingDBs({ client: { app_trial_started_at: '2026-01-01T00:00:00Z', subscription_status: 'canceled' } });
  await svc.grantFreeMonth('u1', dbs);
  assert.equal(dbs.clientDB.tables.clients[0].subscription_status, 'canceled');
});

test('getStatus ends a free month whose date passed and reports trial_expired', async () => {
  const svc = loadOnboardingService();
  const past = new Date(Date.now() - DAY).toISOString();
  const dbs = onboardingDBs({
    client: { subscription_type: 'free_month', subscription_status: 'trialing', subscription_expires_at: past, onboarding_completed: true },
  });
  Object.assign(dbs.adminDB.tables.chat_users[0], { subscription_type: 'free_month', subscription_status: 'trialing' });

  const status = await svc.getStatus('u1', dbs);
  assert.equal(status.subscriptionStatus, 'trial_expired');
  assert.equal(status.freeMonth.expired, true);
  assert.equal(dbs.clientDB.tables.clients[0].subscription_status, 'trial_expired');
  assert.equal(dbs.adminDB.tables.chat_users[0].subscription_status, 'trial_expired');
});

// ── checkout and prices for free-month users ──────────────────────────────────

function loadBillingWith({ clientRow, company = null, paywallSettings = [], subscriptions = [], stripeSubs = [], customers = [], openSessions = [], promos = [] }) {
  const created = [];
  const expired = [];
  const saved = [];
  const updated = [];
  const sessions = openSessions.map((s) => ({ ...s }));
  const stripeStub = {
    checkout: {
      sessions: {
        create: async (cfg) => {
          created.push(cfg);
          const session = { id: `cs_${created.length}`, url: 'https://checkout', created: created.length, mode: cfg.mode, metadata: cfg.metadata, success_url: cfg.success_url, customer: cfg.customer };
          sessions.push(session);
          return session;
        },
        list: async ({ customer }) => ({
          data: sessions
            .filter((s) => (s.customer || 'cus_1') === customer)
            .map((s) => ({ ...s, status: expired.includes(s.id) ? 'expired' : 'open' })),
        }),
        expire: async (id) => {
          if (expired.includes(id)) throw new Error('This session is not open');
          expired.push(id);
        },
      },
    },
    customers: {
      list: async ({ email }) => ({ data: customers.filter((c) => c.email === email) }),
      search: async ({ query }) => ({ data: customers.filter((c) => query === `metadata['user_id']:'${c.metadata?.user_id}'`) }),
      create: async () => ({ id: 'cus_1' }), update: async () => ({}) },
    promotionCodes: { list: async ({ code }) => ({ data: promos.filter((p) => p.code === code) }) },
    subscriptions: {
      list: async ({ customer }) => ({ data: stripeSubs.filter((sub) => sub.customer === customer) }),
      retrieve: async (id) => {
        const hit = stripeSubs.find((sub) => sub.id === id);
        if (!hit) throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' });
        return hit;
      },
    },
  };
  const clientDB = fakeDB({
    clients: [{ user_id: 'u1', ...clientRow }],
    paywall_settings: paywallSettings,
    stripe_subscriptions: subscriptions,
  });
  const adminDB = fakeDB({ companies: [] });
  stubModule('config/stripe.js', stripeStub);
  stubModule('config/db.js', { clientDB, adminDB, supabaseAuth: clientDB });
  stubModule('services/membership-pricing.js', {
    getMembershipOffer: async () => ({ monthlyCents: 1500, yearlyCents: 14400, monthlyPriceId: 'price_global_m', yearlyPriceId: 'price_global_y' }),
    toPublicOffer: () => ({ monthlyDollars: 15, yearlyDollars: 144, yearlyPerMonthDollars: 12, savingsDollars: 36 }),
  });
  stubModule('services/stripe.service.js', { handleCheckoutCompleted: async () => {}, handleSubscriptionCreated: async (sub) => { saved.push(sub.id); }, handleSubscriptionUpdated: async (sub) => { updated.push(sub); } });
  stubModule('services/whatsapp.service.js', { sendWhatsAppWelcomeByUserId: async () => ({ success: true }) });
  stubModule('modules/onboarding/onboarding.service.js', { resolveUserCompany: async () => company });
  const ctrlPath = require.resolve('../modules/billing/billing.controller');
  delete require.cache[ctrlPath];
  return { ctrl: require(ctrlPath), created, saved, expired, updated, stripe: stripeStub };
}

function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

const checkoutReq = { userId: 'u1', authUser: { email: 'a@b.c' }, headers: {}, body: { plan: 'monthly', returnToApp: true } };

test('checkout: paying mid free month is charged when the month ends, with no extra trial', async () => {
  const endsAt = new Date(Date.now() + 10 * DAY);
  const { ctrl, created } = loadBillingWith({
    clientRow: { subscription_type: 'free_month', subscription_status: 'trialing', subscription_expires_at: endsAt.toISOString() },
  });
  const res = fakeRes();
  await ctrl.createCheckoutSession(checkoutReq, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const sub = created[0].subscription_data;
  assert.equal(sub.trial_end, Math.floor(endsAt.getTime() / 1000));
  assert.equal(sub.trial_period_days, undefined);
  assert.equal(sub.metadata.from_free_month, 'true');
});

test('checkout: paying after the free month ended charges right away', async () => {
  const { ctrl, created } = loadBillingWith({
    clientRow: { subscription_type: 'free_month', subscription_status: 'trial_expired', subscription_expires_at: new Date(Date.now() - DAY).toISOString() },
  });
  await ctrl.createCheckoutSession(checkoutReq, fakeRes());
  const sub = created[0].subscription_data;
  assert.equal(sub.trial_end, undefined);
  assert.equal(sub.trial_period_days, undefined);
});

test('checkout: card first gives a first subscription one free month', async () => {
  const { ctrl, created } = loadBillingWith({ clientRow: { subscription_type: null } });
  await ctrl.createCheckoutSession(checkoutReq, fakeRes());
  const sub = created[0].subscription_data;
  assert.equal(sub.trial_period_days, 30);
  assert.equal(created[0].payment_method_collection, 'always');
  assert.equal(sub.metadata.returning_subscriber, undefined);
});

test('checkout: the free days follow card_trial_days', async () => {
  const { ctrl, created } = loadBillingWith({
    clientRow: { subscription_type: null },
    paywallSettings: [{ id: 1, active_flow: 'card_trial', card_trial_days: 14 }],
  });
  await ctrl.createCheckoutSession(checkoutReq, fakeRes());
  assert.equal(created[0].subscription_data.trial_period_days, 14);
});

test('checkout: while the no-card month is on, paying at once keeps the short trial', async () => {
  const { ctrl, created } = loadBillingWith({
    clientRow: { subscription_type: null },
    paywallSettings: switchOn('free_month'),
  });
  await ctrl.createCheckoutSession(checkoutReq, fakeRes());
  assert.equal(created[0].subscription_data.trial_period_days, require('../utils/constants').MEMBERSHIP_TRIAL_DAYS);
});

test('checkout: someone who subscribed before gets no second free month', async () => {
  const { ctrl, created } = loadBillingWith({
    clientRow: { subscription_type: null },
    subscriptions: [{ user_id: 'u1', stripe_subscription_id: 'sub_old', status: 'cancelled' }],
  });
  await ctrl.createCheckoutSession(checkoutReq, fakeRes());
  const sub = created[0].subscription_data;
  assert.equal(sub.trial_period_days, undefined);
  assert.equal(sub.trial_end, undefined);
  assert.equal(sub.metadata.returning_subscriber, 'true');

  const res = fakeRes();
  await ctrl.getMembershipPrices({ userId: 'u1' }, res);
  assert.equal(res.body.trialDays, 0);
});

test('checkout: another user\'s old subscription does not take the free month away', async () => {
  const { ctrl, created } = loadBillingWith({
    clientRow: { subscription_type: null },
    subscriptions: [{ user_id: 'someone-else', stripe_subscription_id: 'sub_old', status: 'cancelled' }],
  });
  await ctrl.createCheckoutSession(checkoutReq, fakeRes());
  assert.equal(created[0].subscription_data.trial_period_days, 30);
});

test('membership-prices: card first shows one free month', async () => {
  const { ctrl } = loadBillingWith({ clientRow: { subscription_type: null } });
  const res = fakeRes();
  await ctrl.getMembershipPrices({ userId: 'u1' }, res);
  assert.equal(res.body.trialDays, 30);
  assert.equal(res.body.monthlyDollars, 15);
});

// What the app says and what Stripe is told must be the same, down to the last days.
for (const [hours, days] of [[1, 0], [47, 0], [49, 2], [11.1 * 24, 11]]) {
  test(`free month with ${hours} hours left: the price screen and checkout agree`, async () => {
    const endsAt = new Date(Date.now() + hours * 3600 * 1000);
    const { ctrl, created } = loadBillingWith({
      clientRow: { subscription_type: 'free_month', subscription_status: 'trialing', subscription_expires_at: endsAt.toISOString() },
    });
    const res = fakeRes();
    await ctrl.getMembershipPrices({ userId: 'u1' }, res);
    await ctrl.createCheckoutSession(checkoutReq, fakeRes());
    const trialEnd = created[0].subscription_data.trial_end;
    assert.equal(res.body.trialDays, days);
    assert.equal(res.body.firstChargeAt, trialEnd ? new Date(trialEnd * 1000).toISOString() : null);
    assert.equal(trialEnd === undefined, days === 0);
  });
}

test('membership-prices: free-month users see days until their first charge', async () => {
  const { ctrl } = loadBillingWith({
    clientRow: { subscription_type: 'free_month', subscription_status: 'trialing', subscription_expires_at: new Date(Date.now() + 10 * DAY + 60_000).toISOString() },
  });
  const res = fakeRes();
  await ctrl.getMembershipPrices({ userId: 'u1' }, res);
  assert.equal(res.body.trialDays, 10);
  assert.equal(res.body.monthlyDollars, 15);

  const expired = loadBillingWith({
    clientRow: { subscription_type: 'free_month', subscription_status: 'trial_expired', subscription_expires_at: new Date(Date.now() - DAY).toISOString() },
  });
  const res2 = fakeRes();
  await expired.ctrl.getMembershipPrices({ userId: 'u1' }, res2);
  assert.equal(res2.body.trialDays, 0);
});

test('getStatus returns free month progress: meals, days logged and weight change', async () => {
  const svc = loadOnboardingService();
  const dbs = onboardingDBs({
    client: {
      subscription_type: 'free_month',
      subscription_status: 'trialing',
      subscription_expires_at: new Date(Date.now() + 5 * DAY).toISOString(),
      app_trial_started_at: '2026-10-01T08:00:00Z',
    },
  });
  Object.assign(dbs.adminDB.tables.chat_users[0], { subscription_type: 'free_month', subscription_status: 'trialing' });
  dbs.adminDB.tables.food_logs = [
    { user_id: 1, log_date: '2026-09-30' },
    { user_id: 1, log_date: '2026-10-02' },
    { user_id: 1, log_date: '2026-10-02' },
    { user_id: 1, log_date: '2026-10-05' },
    { user_id: 2, log_date: '2026-10-05' },
  ];
  dbs.adminDB.tables.weight_logs = [
    { user_code: 'A', weight_kg: 82, measurement_date: '2026-10-01' },
    { user_code: 'A', weight_kg: 79.6, measurement_date: '2026-10-15' },
  ];
  const status = await svc.getStatus('u1', dbs);
  assert.equal(status.freeMonth.expired, false);
  assert.deepEqual(status.freeMonth.progress, { mealsLogged: 3, daysLogged: 2, weightChangeKg: -2.4 });
});

// ── the website's plans page and paying twice ─────────────────────────────────

const { MEMBERSHIP_MONTHLY_PRICE_ID } = require('../utils/constants');
const membershipSub = (over = {}) => ({
  id: 'sub_1',
  customer: 'cus_1',
  status: 'active',
  metadata: { user_id: 'u1' },
  items: { data: [{ price: { id: MEMBERSHIP_MONTHLY_PRICE_ID, product: 'prod_x' } }] },
  ...over,
});
const webReq = { ...checkoutReq, headers: { origin: 'https://site.example/' }, body: { plan: 'yearly', returnTo: 'plans' } };

test('website checkout: comes back to the plans page and stays in US dollars', async () => {
  const { ctrl, created } = loadBillingWith({ clientRow: { subscription_type: null } });
  await ctrl.createCheckoutSession(webReq, fakeRes());
  assert.equal(created[0].success_url, 'https://site.example/plans?session_id={CHECKOUT_SESSION_ID}');
  assert.equal(created[0].cancel_url, 'https://site.example/plans?checkout=cancel');
  assert.deepEqual(created[0].adaptive_pricing, { enabled: false });
  assert.equal(created[0].metadata.plan, 'yearly');
});

test('app checkout: still comes back to the app', async () => {
  const { ctrl, created } = loadBillingWith({ clientRow: { subscription_type: null } });
  await ctrl.createCheckoutSession({ ...checkoutReq, body: { plan: 'yearly', returnToApp: true, returnTo: 'plans' } }, fakeRes());
  assert.match(created[0].success_url, /^betterchoicemobile:/);
});

for (const status of ['trialing', 'active', 'past_due', 'unpaid']) {
  test(`checkout: a ${status} membership is never sold twice`, async () => {
    const { ctrl, created, saved } = loadBillingWith({ clientRow: {}, stripeSubs: [membershipSub({ status })] });
    const res = fakeRes();
    await ctrl.createCheckoutSession(webReq, res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'already_subscribed');
    assert.equal(created.length, 0);
    // A payment whose webhook never arrived is saved on the way, so the account opens.
    assert.deepEqual(saved, ['sub_1']);
  });
}

test('checkout: the app cannot buy a second membership either', async () => {
  const { ctrl, created } = loadBillingWith({ clientRow: {}, stripeSubs: [membershipSub()] });
  const res = fakeRes();
  await ctrl.createCheckoutSession(checkoutReq, res);
  assert.equal(res.statusCode, 409);
  assert.equal(created.length, 0);
});

test('checkout: a membership under an older Stripe customer still counts', async () => {
  const { ctrl } = loadBillingWith({
    clientRow: {},
    stripeSubs: [membershipSub({ customer: 'cus_old' })],
    subscriptions: [{ user_id: 'u1', stripe_subscription_id: 'sub_1', status: 'active' }],
  });
  const res = fakeRes();
  await ctrl.createCheckoutSession(webReq, res);
  assert.equal(res.statusCode, 409);
});

test('checkout: ended, unrelated or someone else\'s subscriptions do not block a purchase', async () => {
  const cases = {
    ended: { stripeSubs: [membershipSub({ status: 'canceled' })] },
    'our row says active, Stripe says ended': {
      stripeSubs: [membershipSub({ status: 'canceled', customer: 'cus_old' })],
      subscriptions: [{ user_id: 'u1', stripe_subscription_id: 'sub_1', status: 'active' }],
    },
    'our row points at nothing': { subscriptions: [{ user_id: 'u1', stripe_subscription_id: 'sub_gone', status: 'active' }] },
    'coaching, not a membership': { stripeSubs: [membershipSub({ items: { data: [{ price: { id: 'price_coaching', product: 'prod_coaching' } }] } })] },
    'another account with the same email': { stripeSubs: [membershipSub({ metadata: { user_id: 'u2' } })] },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const { ctrl, created } = loadBillingWith({ clientRow: {}, ...setup });
    const res = fakeRes();
    await ctrl.createCheckoutSession(webReq, res);
    assert.equal(res.statusCode, 200, `${name}: ${JSON.stringify(res.body)}`);
    assert.equal(created.length, 1, name);
  }
});

test('checkout: opening a new one closes this person\'s older unpaid one, and only theirs', async () => {
  const { ctrl, created, expired } = loadBillingWith({
    clientRow: {},
    openSessions: [
      { id: 'cs_old', mode: 'subscription', metadata: { user_id: 'u1' } },
      { id: 'cs_other', mode: 'subscription', metadata: { user_id: 'u2' } },
    ],
  });
  await ctrl.createCheckoutSession(webReq, fakeRes());
  assert.deepEqual(expired, ['cs_old']);
  assert.equal(created.length, 1);
});

test('checkout: when Stripe cannot say, nothing is sold', async () => {
  const { ctrl, created } = loadBillingWith({ clientRow: {} });
  require('../config/stripe').subscriptions.list = async () => { throw new Error('stripe is down'); };
  const res = fakeRes();
  await ctrl.createCheckoutSession(webReq, res);
  assert.equal(res.statusCode, 500);
  assert.equal(created.length, 0);
});

const until = async (check) => { while (!check()) await new Promise((resolve) => setImmediate(resolve)); };

test('checkout: two at the same moment leave one payment page open, and it is one they were given', async () => {
  const { ctrl, created, expired, stripe } = loadBillingWith({ clientRow: {} });
  // Hold both right after creating, so each one sees the other's.
  const { create } = stripe.checkout.sessions;
  stripe.checkout.sessions.create = async (cfg) => {
    const session = await create(cfg);
    await until(() => created.length === 2);
    return session;
  };
  const answers = [fakeRes(), fakeRes()];
  await Promise.all(answers.map((res) => ctrl.createCheckoutSession(webReq, res)));
  assert.deepEqual(expired, ['cs_1']);
  assert.deepEqual(answers.map((res) => res.body.sessionId), ['cs_2', 'cs_2']);
});

test('checkout: when the customer or the older payment page cannot be checked, nothing is sold', async () => {
  const older = [{ id: 'cs_old', mode: 'subscription', metadata: { user_id: 'u1' } }];
  const fail = async () => { throw new Error('stripe is down'); };
  const breaks = {
    'customer lookup': (stripe) => { stripe.customers.list = fail; },
    'open payment pages': (stripe) => { stripe.checkout.sessions.list = fail; },
    'closing the older one': (stripe) => { stripe.checkout.sessions.expire = fail; },
  };
  for (const [name, breakIt] of Object.entries(breaks)) {
    const { ctrl, created, stripe } = loadBillingWith({ clientRow: {}, openSessions: older });
    breakIt(stripe);
    const res = fakeRes();
    await ctrl.createCheckoutSession(webReq, res);
    assert.equal(res.statusCode, 500, name);
    assert.equal(created.length, 0, name);
  }
});

test('checkout: an older page paid while we were closing it is not sold again', async () => {
  const stripeSubs = [];
  const { ctrl, created, saved, stripe } = loadBillingWith({
    clientRow: {},
    stripeSubs,
    openSessions: [{ id: 'cs_old', mode: 'subscription', metadata: { user_id: 'u1' } }],
  });
  stripe.checkout.sessions.expire = async () => {
    stripeSubs.push(membershipSub());
    throw new Error('This session is not open');
  };
  const res = fakeRes();
  await ctrl.createCheckoutSession(webReq, res);
  assert.equal(res.body.code, 'already_subscribed');
  assert.equal(created.length, 0);
  assert.deepEqual(saved, ['sub_1']);
});

test('checkout: a price or date that is not what the page showed is not sold', async () => {
  const send = async (setup, shown) => {
    const { ctrl, created } = loadBillingWith(setup);
    const res = fakeRes();
    await ctrl.createCheckoutSession({ ...webReq, body: { ...webReq.body, shown } }, res);
    return [res.body.code || 'sold', created.length];
  };
  const expiredMonth = { clientRow: { subscription_type: 'free_month', subscription_status: 'trial_expired' } };
  const inDays = (days) => new Date(Date.now() + days * DAY).toISOString();
  assert.deepEqual(await send(expiredMonth, { dollars: 144, firstChargeAt: null }), ['sold', 1]);
  assert.deepEqual(await send(expiredMonth, { dollars: 90, firstChargeAt: null }), ['offer_changed', 0]);
  assert.deepEqual(await send(expiredMonth, { dollars: 144, trialDays: 30 }), ['offer_changed', 0]);

  // Free days, but not the ones the page promised.
  const freeMonth = { clientRow: { subscription_type: 'free_month', subscription_status: 'trialing', subscription_expires_at: inDays(20) } };
  assert.deepEqual(await send(freeMonth, { dollars: 144, trialDays: 19, firstChargeAt: inDays(20) }), ['sold', 1]);
  assert.deepEqual(await send(freeMonth, { dollars: 144, trialDays: 19, firstChargeAt: inDays(23) }), ['offer_changed', 0]);

  // The page was opened for someone else.
  assert.deepEqual(await send(expiredMonth, { userId: 'u2', dollars: 144, firstChargeAt: null }), ['other_account', 0]);
  assert.deepEqual(await send(expiredMonth, { userId: 'u1', dollars: 144, firstChargeAt: null }), ['sold', 1]);

  // A coach's own price is kept in dollars, the general one in cents.
  const coach = {
    clientRow: { subscription_type: null },
    company: {
      companyId: 'c1',
      companyConfig: { pricing: { offer: { monthlyPriceId: 'price_cm', yearlyPriceId: 'price_cy', monthlyDollars: 9.5, yearlyDollars: 90, trialDays: 7 } } },
    },
  };
  assert.deepEqual(await send(coach, { dollars: 90, trialDays: 7 }), ['sold', 1]);
  assert.deepEqual(await send(coach, { dollars: 144, trialDays: 7 }), ['offer_changed', 0]);
  assert.deepEqual(await send(coach, { dollars: 90, trialDays: 60 }), ['offer_changed', 0]);
});

test('checkout: when the free month cannot be read, nobody is charged early', async () => {
  const { ctrl, created } = loadBillingWith({ clientRow: {} });
  const { clientDB } = require('../config/db');
  const { from } = clientDB;
  clientDB.from = (table) => {
    if (table !== 'clients') return from(table);
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: null, error: { message: 'down' } }) };
    return q;
  };
  const res = fakeRes();
  await ctrl.createCheckoutSession(webReq, res);
  assert.equal(res.statusCode, 500);
  assert.equal(created.length, 0);
});

test('checkout: an open page under the email they had before is closed too', async () => {
  const { ctrl, expired } = loadBillingWith({
    clientRow: {},
    customers: [{ id: 'cus_old', email: 'old@example.com', metadata: { user_id: 'u1' } }],
    openSessions: [{ id: 'cs_old', customer: 'cus_old', mode: 'subscription', metadata: { user_id: 'u1' } }],
  });
  await ctrl.createCheckoutSession(webReq, fakeRes());
  assert.deepEqual(expired, ['cs_old']);
});

test('checkout: at the same moment, a request never gets a payment page with another choice', async () => {
  const { ctrl, created, expired, stripe } = loadBillingWith({ clientRow: {} });
  const { create } = stripe.checkout.sessions;
  stripe.checkout.sessions.create = async (cfg) => {
    const session = await create(cfg);
    await until(() => created.length === 2);
    return session;
  };
  const answers = [fakeRes(), fakeRes()];
  await Promise.all(['yearly', 'monthly'].map((plan, i) =>
    ctrl.createCheckoutSession({ ...webReq, body: { ...webReq.body, plan } }, answers[i])));
  assert.deepEqual(expired, ['cs_1']);
  const given = answers.map((res) => res.body.sessionId || res.body.code).sort();
  assert.deepEqual(given, ['checkout_replaced', 'cs_2']);
  const winner = answers.findIndex((res) => res.body.sessionId === 'cs_2');
  assert.equal(created[1].metadata.plan, ['yearly', 'monthly'][winner]);
});

test('website checkout: a promised discount that Stripe does not have is not dropped in silence', async () => {
  const { ctrl, created } = loadBillingWith({ clientRow: {} });
  const res = fakeRes();
  await ctrl.createCheckoutSession({ ...webReq, body: { ...webReq.body, promoCode: 'SAVE20' } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'discount_unavailable');
  assert.equal(created.length, 0);
});

test('grantFreeMonth does not replace a membership paid for on the website', async () => {
  const svc = loadOnboardingService();
  const dbs = onboardingDBs({ client: { subscription_type: 'membership', subscription_status: 'trialing' }, settings: switchOn('free_month') });
  dbs.clientDB.tables.stripe_subscriptions = [{ user_id: 'u1', stripe_subscription_id: 'sub_1', status: 'trialing' }];
  await svc.grantFreeMonth('u1', dbs);
  assert.equal(dbs.clientDB.tables.clients[0].subscription_type, 'membership');
});

test('checkout: a saved Stripe customer that no longer exists does not stop a purchase', async () => {
  const { ctrl, created, stripe } = loadBillingWith({
    clientRow: {},
    subscriptions: [{ user_id: 'u1', stripe_subscription_id: 'sub_gone', stripe_customer_id: 'cus_gone', status: 'cancelled' }],
  });
  const gone = (list) => async (query) => {
    if (query.customer === 'cus_gone') throw Object.assign(new Error('No such customer'), { code: 'resource_missing' });
    return list(query);
  };
  stripe.subscriptions.list = gone(stripe.subscriptions.list);
  stripe.checkout.sessions.list = gone(stripe.checkout.sessions.list);
  const res = fakeRes();
  await ctrl.createCheckoutSession(webReq, res);
  assert.equal(res.statusCode, 200);
  assert.equal(created.length, 1);
});

test('checkout: a plan on a shared Stripe customer that our records give to someone else is not theirs', async () => {
  const shared = membershipSub({ metadata: {} });
  const { ctrl, created, saved, updated } = loadBillingWith({
    clientRow: {},
    stripeSubs: [shared],
    subscriptions: [{ user_id: 'u2', stripe_subscription_id: 'sub_1', status: 'active' }],
  });
  await ctrl.createCheckoutSession(webReq, fakeRes());
  assert.equal(created.length, 1);
  assert.deepEqual([saved, updated], [[], []]);
});
