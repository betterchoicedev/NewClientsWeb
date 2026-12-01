// Run: node --test tests/codeRedemptions.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TABLE,
  normalizeCode,
  recordCodeUse,
  recordFirstPayment,
  checkoutPromotionCodeIds,
  recordCheckoutCodes,
} = require('../services/code-redemptions');

// ── In-memory Supabase stand-in ─────────────────────────────────────────────────────

function fakeDB(tables, { missing = [] } = {}) {
  const from = (table) => {
    const q = { op: 'select', filters: [], payload: null };
    const rows = () => (tables[table] ||= []);
    const run = () => {
      if (missing.includes(table)) return { data: null, error: { code: '42P01', message: `relation "${table}" does not exist` } };
      if (q.op === 'insert') {
        rows().push(...q.payload.map((r) => ({ ...r })));
        return { data: null, error: null };
      }
      const hit = rows().filter((row) => q.filters.every((f) => f(row)));
      if (q.op === 'update') {
        hit.forEach((r) => Object.assign(r, q.payload));
        return { data: null, error: null };
      }
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const b = {
      select() { return b; },
      update(patch) { q.op = 'update'; q.payload = patch; return b; },
      insert(list) { q.op = 'insert'; q.payload = list; return b; },
      eq(col, val) { q.filters.push((r) => r[col] === val); return b; },
      is(col, val) { q.filters.push((r) => (r[col] ?? null) === val); return b; },
      async maybeSingle() { const { data, error } = run(); return { data: data?.[0] || null, error }; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return b;
  };
  return { from, tables };
}

const USER = '11111111-1111-4111-8111-111111111111';
const GYM = '22222222-2222-4222-8222-222222222222';
const T1 = new Date('2026-12-01T10:00:00.000Z');
const T2 = new Date('2026-12-20T10:00:00.000Z');

test('normalizeCode upper-cases and rejects junk', () => {
  assert.equal(normalizeCode(' gym-tlv2 '), 'GYM-TLV2');
  assert.equal(normalizeCode('two words'), null);
  assert.equal(normalizeCode(''), null);
  assert.equal(normalizeCode(null), null);
});

test('a free code use is recorded once per user and code', async () => {
  const db = fakeDB({});
  const use = { userId: USER, userCode: 'ABC123', code: 'gymfree', codeType: 'free', companyId: GYM, freeMonths: 2 };
  assert.equal(await recordCodeUse({ ...use, now: T1 }, db), true);
  assert.equal(await recordCodeUse({ ...use, now: T2 }, db), true);
  const rows = db.tables[TABLE];
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { code: rows[0].code, type: rows[0].code_type, months: rows[0].free_months, company: rows[0].company_id, at: rows[0].redeemed_at },
    { code: 'GYMFREE', type: 'free', months: 2, company: GYM, at: T1.toISOString() }
  );
});

test('recording never throws and is silent before the SQL is run', async () => {
  const db = fakeDB({}, { missing: [TABLE] });
  assert.equal(await recordCodeUse({ userId: USER, code: 'GYMFREE', codeType: 'free' }, db), false);
  assert.equal(await recordFirstPayment(USER, db), false);
  assert.equal(await recordCodeUse({ userId: USER, code: 'GYMFREE', codeType: 'free' }, null), false);
  assert.equal(await recordCodeUse({ userId: USER, code: 'GYMFREE', codeType: 'other' }, fakeDB({})), false);
});

test('the first payment is stamped once and later payments keep the first date', async () => {
  const db = fakeDB({ [TABLE]: [{ user_id: USER, code: 'GYMFREE', first_paid_at: null }] });
  await recordFirstPayment(USER, db, T1);
  await recordFirstPayment(USER, db, T2);
  assert.equal(db.tables[TABLE][0].first_paid_at, T1.toISOString());
});

test('promotion codes come from session.discounts, else from the expanded breakdown', async () => {
  assert.deepEqual(await checkoutPromotionCodeIds({ discounts: [{ promotion_code: 'promo_1' }] }), ['promo_1']);
  const stripeClient = {
    checkout: {
      sessions: {
        retrieve: async () => ({ total_details: { breakdown: { discounts: [{ discount: { promotion_code: 'promo_2' } }] } } }),
      },
    },
  };
  assert.deepEqual(
    await checkoutPromotionCodeIds({ id: 'cs_1', total_details: { amount_discount: 500 } }, stripeClient),
    ['promo_2']
  );
  assert.deepEqual(await checkoutPromotionCodeIds({ id: 'cs_1', total_details: { amount_discount: 0 } }, stripeClient), []);
});

test('a paid checkout with a company discount code records the code and the first payment', async () => {
  const adminDB = fakeDB({
    companies: [{ id: GYM, config: { pricing: { promoCodes: [{ promoCodeText: 'GYM20', stripePromotionCodeId: 'promo_9' }] } } }],
  });
  const clientDB = fakeDB({ clients: [{ user_id: USER, user_code: 'ABC123', email: 'a@example.com' }] });
  const stripeClient = { promotionCodes: { retrieve: async () => ({ code: 'gym20' }) } };
  await recordCheckoutCodes(
    { id: 'cs_9', metadata: { user_id: USER }, discounts: [{ promotion_code: 'promo_9' }], amount_total: 4000, payment_status: 'paid' },
    { clientDB, adminDB, stripeClient, now: T1 }
  );
  const row = adminDB.tables[TABLE][0];
  assert.equal(row.code, 'GYM20');
  assert.equal(row.code_type, 'discount');
  assert.equal(row.company_id, GYM);
  assert.equal(row.user_code, 'ABC123');
  assert.equal(row.stripe_checkout_session_id, 'cs_9');
  assert.equal(row.first_paid_at, T1.toISOString());
});

test('a free (100% off) checkout records the code but no payment', async () => {
  const adminDB = fakeDB({ companies: [] });
  const clientDB = fakeDB({ clients: [{ user_id: USER, user_code: 'ABC123' }] });
  const stripeClient = { promotionCodes: { retrieve: async () => ({ code: 'WELOVEBEN' }) } };
  await recordCheckoutCodes(
    { id: 'cs_0', client_reference_id: USER, discounts: [{ promotion_code: 'promo_0' }], amount_total: 0, payment_status: 'no_payment_required' },
    { clientDB, adminDB, stripeClient, now: T1 }
  );
  const row = adminDB.tables[TABLE][0];
  assert.equal(row.code, 'WELOVEBEN');
  assert.equal(row.company_id, null);
  assert.equal(row.first_paid_at ?? null, null);
});
