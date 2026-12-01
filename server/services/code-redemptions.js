// Who used which promo code (table code_redemptions, server/sql/code_redemptions.sql).
// Written when a free-access code is applied in the app and when a Stripe checkout completes
// with a discount code; the user's first real payment is stamped on their rows. The dietitian
// site reads it for the per-code usage count and user list (commission for partners).
//
// Recording never blocks or fails a code, a checkout or a webhook: every problem is logged
// and swallowed, and the table not existing yet (SQL not run) is silent.

const stripe = require('../config/stripe');

const TABLE = 'code_redemptions';
const CODE_TYPES = new Set(['free', 'discount']);

function tableMissing(error) {
  const code = error?.code;
  const message = String(error?.message || '');
  return code === '42P01' || code === 'PGRST205' || /does not exist|schema cache/i.test(message);
}

function warn(what, error) {
  if (!tableMissing(error)) console.warn(`code redemption ${what} failed`, error?.message || error);
}

/** " betterfree " -> "BETTERFREE"; null when it is not a usable code. */
function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toUpperCase();
  return /^[A-Z0-9_-]{1,40}$/.test(value) ? value : null;
}

/**
 * Record that a user used a code. The first use of a code by a user is kept; using it again
 * changes nothing. Returns true when a row exists afterwards.
 */
async function recordCodeUse(
  { userId, userCode, code, codeType, companyId, freeMonths, stripePromotionCodeId, stripeCheckoutSessionId, now = new Date() },
  adminDB
) {
  try {
    const normalized = normalizeCode(code);
    if (!adminDB || !userId || !normalized || !CODE_TYPES.has(codeType)) return false;

    const { data: existing, error: readError } = await adminDB
      .from(TABLE)
      .select('id')
      .eq('user_id', userId)
      .eq('code', normalized)
      .maybeSingle();
    if (readError) { warn('read', readError); return false; }
    if (existing) return true;

    const months = Number(freeMonths);
    const row = {
      user_id: userId,
      user_code: userCode || null,
      code: normalized,
      code_type: codeType,
      company_id: companyId || null,
      free_months: codeType === 'free' && Number.isInteger(months) && months >= 1 && months <= 12 ? months : null,
      stripe_promotion_code_id: stripePromotionCodeId || null,
      stripe_checkout_session_id: stripeCheckoutSessionId || null,
      redeemed_at: now.toISOString(),
    };
    const { error } = await adminDB.from(TABLE).insert([row]);
    if (error) {
      // Two quick uses can race; the unique (user_id, code) keeps one row.
      if (error.code === '23505') return true;
      warn('write', error);
      return false;
    }
    return true;
  } catch (error) {
    warn('record', error);
    return false;
  }
}

/** Stamp the user's first real payment on every code they used that has none yet. */
async function recordFirstPayment(userId, adminDB, now = new Date()) {
  try {
    if (!adminDB || !userId) return false;
    const { error } = await adminDB
      .from(TABLE)
      .update({ first_paid_at: now.toISOString() })
      .eq('user_id', userId)
      .is('first_paid_at', null);
    if (error) { warn('payment stamp', error); return false; }
    return true;
  } catch (error) {
    warn('payment stamp', error);
    return false;
  }
}

/** Stripe promotion code ids used in a completed checkout session. */
async function checkoutPromotionCodeIds(session, stripeClient = stripe) {
  const fromList = (list) =>
    (Array.isArray(list) ? list : [])
      .map((d) => d?.promotion_code || d?.discount?.promotion_code)
      .map((p) => (typeof p === 'string' ? p : p?.id))
      .filter(Boolean);

  const direct = fromList(session?.discounts);
  if (direct.length) return direct;
  if (!session?.id || !(session?.total_details?.amount_discount > 0)) return [];
  const full = await stripeClient.checkout.sessions.retrieve(session.id, { expand: ['total_details.breakdown'] });
  return fromList(full?.total_details?.breakdown?.discounts);
}

/** The company whose discount code list holds this Stripe promotion code (or code text). */
async function findCodeCompany(adminDB, { promotionCodeId, code }) {
  const { data, error } = await adminDB.from('companies').select('id, config');
  if (error) { warn('company lookup', error); return null; }
  for (const company of data || []) {
    let config = company.config;
    if (typeof config === 'string') {
      try { config = JSON.parse(config); } catch (_) { config = null; }
    }
    const promos = config?.pricing?.promoCodes || [];
    const hit = promos.find(
      (p) =>
        (promotionCodeId && p?.stripePromotionCodeId === promotionCodeId) ||
        (code && String(p?.promoCodeText || p?.code || '').toUpperCase() === code)
    );
    if (hit) return company.id;
  }
  return null;
}

/**
 * Record the discount code(s) of a completed checkout, and stamp the first payment when the
 * checkout charged money. Called from the Stripe webhook; never throws.
 */
async function recordCheckoutCodes(session, { clientDB, adminDB, stripeClient = stripe, now = new Date() }) {
  try {
    if (!adminDB || !session) return;
    let userId = session.metadata?.user_id || session.client_reference_id || null;
    let userCode = null;
    if (clientDB) {
      const email = session.customer_details?.email || session.customer_email;
      const query = userId
        ? clientDB.from('clients').select('user_id, user_code').eq('user_id', userId)
        : email
          ? clientDB.from('clients').select('user_id, user_code').eq('email', email)
          : null;
      if (query) {
        const { data } = await query.maybeSingle();
        if (data) { userId = userId || data.user_id; userCode = data.user_code || null; }
      }
    }
    if (!userId) return;

    const ids = await checkoutPromotionCodeIds(session, stripeClient);
    for (const promotionCodeId of ids) {
      const promo = await stripeClient.promotionCodes.retrieve(promotionCodeId);
      const code = normalizeCode(promo?.code);
      if (!code) continue;
      const companyId =
        (await findCodeCompany(adminDB, { promotionCodeId, code })) || session.metadata?.company_id || null;
      await recordCodeUse(
        {
          userId,
          userCode,
          code,
          codeType: 'discount',
          companyId,
          stripePromotionCodeId: promotionCodeId,
          stripeCheckoutSessionId: session.id,
          now,
        },
        adminDB
      );
    }

    if (session.amount_total > 0 && session.payment_status === 'paid') {
      await recordFirstPayment(userId, adminDB, now);
    }
  } catch (error) {
    warn('checkout', error);
  }
}

module.exports = {
  TABLE,
  normalizeCode,
  recordCodeUse,
  recordFirstPayment,
  checkoutPromotionCodeIds,
  findCodeCompany,
  recordCheckoutCodes,
};
