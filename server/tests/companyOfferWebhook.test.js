// Run: node --test tests/companyOfferWebhook.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Keep the real Stripe client out of this test.
const stripePath = require.resolve(path.join(__dirname, '..', 'config', 'stripe.js'));
require.cache[stripePath] = { id: stripePath, filename: stripePath, loaded: true, exports: {} };

const { handlePaymentFailed, handleSubscriptionDeleted, handleSubscriptionUpdated, resolveSubscriptionType, removeUserFromStripeUsageLog } = require('../services/stripe.service');

test('subscriptions with offer metadata are company_offer', () => {
  assert.equal(resolveSubscriptionType('prod_x', 'price_x', { metadata: { offer_company_id: 'c1' } }), 'company_offer');
  assert.equal(resolveSubscriptionType('prod_x', 'price_x', { metadata: {} }), 'unknown');
  assert.equal(resolveSubscriptionType('prod_x', 'price_x'), 'unknown');
});

test('removeUserFromStripeUsageLog deletes by user_code', async () => {
  const calls = [];
  const clientDB = {
    from(table) {
      const q = {
        select: () => q,
        delete: () => { calls.push(['delete', table]); return q; },
        eq: (col, val) => {
          calls.push(['eq', table, col, val]);
          return table === 'stripe_usage_log' ? Promise.resolve({ error: null }) : q;
        },
        maybeSingle: async () => ({ data: { user_code: 'ABC' } }),
      };
      return q;
    },
  };
  await removeUserFromStripeUsageLog('u1', clientDB);
  assert.deepEqual(calls.filter((c) => c[1] === 'stripe_usage_log'), [
    ['delete', 'stripe_usage_log'],
    ['eq', 'stripe_usage_log', 'user_code', 'ABC'],
  ]);
});

function fakeDB(tables) {
  return {
    from: (table) => {
      const filters = [];
      let patch = null;
      const run = () => {
        const hit = (tables[table] || []).filter((row) => filters.every((f) => f(row)));
        if (patch) hit.forEach((row) => Object.assign(row, patch));
        return { data: hit, error: null };
      };
      const q = {
        select: () => q,
        update: (next) => { patch = next; return q; },
        delete: () => q,
        eq: (col, val) => { filters.push((row) => row[col] === val); return q; },
        in: (col, vals) => { filters.push((row) => vals.includes(row[col])); return q; },
        order: () => q,
        limit: () => q,
        maybeSingle: async () => ({ data: run().data[0] || null, error: null }),
        single: async () => ({ data: run().data[0] || null, error: null }),
        then: (resolve, reject) => Promise.resolve(run()).then(resolve, reject),
      };
      return q;
    },
  };
}

// One of two memberships ended. Access goes only when nothing else is being paid.
for (const [other, expected] of [['active', 'active'], ['cancelled', 'cancelled']]) {
  test(`a subscription ended while the other one is ${other}: access is ${expected}`, async () => {
    const tables = {
      clients: [{ user_id: 'u1', user_code: 'A', email: 'account@example.com', subscription_status: 'active' }],
      stripe_subscriptions: [
        { user_id: 'u1', stripe_subscription_id: 'sub_ended', status: 'active' },
        { user_id: 'u1', stripe_subscription_id: 'sub_other', status: other },
      ],
    };
    const db = fakeDB(tables);
    // Stripe knows another email than the account has.
    require(stripePath).subscriptions = { retrieve: async (id) => ({ id, status: other }) };
    require(stripePath).customers = { retrieve: async () => ({ email: 'stripe@example.com' }) };
    await handleSubscriptionDeleted(
      { id: 'sub_ended', customer: 'cus_1', status: 'canceled', metadata: { user_id: 'u1' }, items: { data: [{ price: { id: 'price_x', product: 'prod_x' } }] } },
      { clientDB: db, adminDB: db },
    );
    assert.equal(tables.clients[0].subscription_status, expected);
  });
}

const subscription = (status) => ({
  id: 'sub_1', customer: 'cus_1', status, created: 1, current_period_start: 1, current_period_end: 2,
  metadata: { user_id: 'u1' }, items: { data: [{ price: { id: 'price_x', product: 'prod_x', unit_amount: 1500 } }] },
});
const account = (type, rows = [], expires = null) => ({
  clients: [{ user_id: 'u1', user_code: 'A', subscription_type: type, subscription_status: 'active', subscription_expires_at: expires }],
  stripe_subscriptions: [{ user_id: 'u1', stripe_subscription_id: 'sub_1', status: 'active' }, ...rows],
  stripe_payments: [],
});
const second = { user_id: 'u1', stripe_subscription_id: 'sub_2', status: 'active' };

// What Stripe says now, the account, and the access that must be left.
for (const [name, now, tables, access] of [
  ['the payment went through in the meantime', 'active', account('membership'), 'active'],
  ['it is still unpaid', 'past_due', account('membership'), 'past_due'],
  ['another membership is paid', 'past_due', account('membership', [second]), 'active'],
  ['the plan has ended since', 'canceled', account('membership'), 'active'],
  ['they are on a free code', 'past_due', account('free_tier'), 'active'],
  ['their free month still runs', 'past_due', account('free_month', [], new Date(Date.now() + 9 * 86400e3).toISOString()), 'active'],
  ['their free month is over', 'past_due', account('free_month', [], new Date(Date.now() - 86400e3).toISOString()), 'past_due'],
]) {
  test(`a failed payment when ${name}: access is ${access}`, async () => {
    const db = { ...fakeDB(tables) };
    const { from } = db;
    db.from = (table) => ({ ...from(table), insert: async () => ({ error: null }) });
    require(stripePath).subscriptions = {
      retrieve: async (id) => (id === 'sub_1' ? subscription(now) : { id, status: 'active' }),
    };
    await handlePaymentFailed({ id: 'in_1', subscription: 'sub_1', amount_due: 1500, created: 1 }, { clientDB: db, adminDB: db });
    assert.equal(tables.clients[0].subscription_status, access);
    assert.equal(tables.stripe_subscriptions[0].status, now === 'past_due' ? 'past_due' : 'active');
  });
}

test('an update that says unpaid does not lock someone with another paid membership', async () => {
  const tables = account('membership', [second]);
  const db = fakeDB(tables);
  require(stripePath).subscriptions = { retrieve: async (id) => ({ id, status: 'active' }) };
  await handleSubscriptionUpdated(subscription('past_due'), { clientDB: db, adminDB: db });
  assert.equal(tables.stripe_subscriptions[0].status, 'past_due');
  assert.equal(tables.clients[0].subscription_status, 'active');
});

test('an ended plan closes the account our row names, also when Stripe has the older login', async () => {
  const tables = account('membership');
  const db = fakeDB(tables);
  require(stripePath).customers = { retrieve: async () => ({ email: 'stripe@example.com' }) };
  await handleSubscriptionDeleted({ ...subscription('canceled'), metadata: { user_id: 'u_before' } }, { clientDB: db, adminDB: db });
  assert.equal(tables.clients[0].subscription_status, 'cancelled');
});

test('an ended plan while Stripe cannot say if another one is paid: the webhook fails, so it comes again', async () => {
  const tables = account('membership', [second]);
  const db = fakeDB(tables);
  require(stripePath).subscriptions = { retrieve: async () => { throw new Error('stripe is down'); } };
  await assert.rejects(handleSubscriptionDeleted(subscription('canceled'), { clientDB: db, adminDB: db }), /stripe is down/);
  assert.equal(tables.clients[0].subscription_status, 'active');
});
