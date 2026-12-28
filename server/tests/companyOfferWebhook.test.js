// Run: node --test tests/companyOfferWebhook.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Keep the real Stripe client out of this test.
const stripePath = require.resolve(path.join(__dirname, '..', 'config', 'stripe.js'));
require.cache[stripePath] = { id: stripePath, filename: stripePath, loaded: true, exports: {} };

const { handleSubscriptionDeleted, resolveSubscriptionType, removeUserFromStripeUsageLog } = require('../services/stripe.service');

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
    const db = {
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
    // Stripe knows another email than the account has.
    require(stripePath).customers = { retrieve: async () => ({ email: 'stripe@example.com' }) };
    await handleSubscriptionDeleted(
      { id: 'sub_ended', customer: 'cus_1', status: 'canceled', metadata: { user_id: 'u1' }, items: { data: [{ price: { id: 'price_x', product: 'prod_x' } }] } },
      { clientDB: db, adminDB: db },
    );
    assert.equal(tables.clients[0].subscription_status, expected);
  });
}
