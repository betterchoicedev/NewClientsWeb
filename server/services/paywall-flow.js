// Payment step of onboarding. One switch in Supabase (public.paywall_settings) says
// whether a free month needs a card:
//
//   card_trial  card first: the client enters a card at checkout, the first
//               card_trial_days days are free (30 = one month), then the card is charged
//   free_month  no card: one tap starts the free month; the app locks when it ends
//               until they pay
//
// The switch covers everyone. A client whose dietitian picked a plan preset gets that
// preset's prices and trial; a preset "free month" follows the switch too (with a card
// when the switch says card first). Other company / invite-link users always enter a
// card; without an offer of their own they get the same free days as everyone else.
// Normal signups are put under the BetterChoice company, so that company counts as no
// company. See sql/paywall_flows.sql and sql/paywall_card_first.sql.

const { MEMBERSHIP_TRIAL_DAYS, BETTERCHOICE_COMPANY_ID } = require('../utils/constants');
const { presetPaywallFlow } = require('./dietitian-invite');

const FREE_MONTH_FLOW = 'free_month';
const CARD_TRIAL_FLOW = 'card_trial';
const DEFAULT_FREE_MONTH_DAYS = 30;
// Free days before the first charge when the card comes first: one month.
const DEFAULT_CARD_FREE_DAYS = 30;
// Days left on which the app shows the countdown and sends reminders.
const REMINDER_DAYS = [7, 3, 1, 0];

// Written to clients / chat_users while the no-card free month runs and after it ends.
const FREE_MONTH_SUBSCRIPTION_TYPE = 'free_month';
const TRIAL_EXPIRED_STATUS = 'trial_expired';

// Stripe Checkout needs trial_end at least 48 hours ahead.
const MIN_CHECKOUT_TRIAL_MS = 48 * 3600 * 1000;
const DAY_MS = 86_400_000;

const CARD_FIRST = Object.freeze({
  cardRequired: true,
  freeMonthDays: DEFAULT_FREE_MONTH_DAYS,
  cardTrialDays: DEFAULT_CARD_FREE_DAYS,
});

function tableMissing(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || '');
  return code === 'PGRST205' || code === '42P01' || /does not exist|schema cache/i.test(message);
}

function daysBetween(value, min, max) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

// The switch as stored. When it cannot be read: card first, one month free.
async function readPaywallSwitch(clientDB) {
  if (!clientDB) return CARD_FIRST;
  // card_trial_days is newer than the table, so every column is read: a table without it still works.
  const { data, error } = await clientDB.from('paywall_settings').select('*').eq('id', 1).maybeSingle();
  if (error && !tableMissing(error)) console.warn('paywall_settings read failed', error.message);
  if (error || !data) return CARD_FIRST;

  const noCard = data.active_flow === FREE_MONTH_FLOW;
  return {
    cardRequired: !noCard,
    freeMonthDays: daysBetween(data.free_month_days, 1, 365) ?? DEFAULT_FREE_MONTH_DAYS,
    // While the no-card month is on, a client who prefers to pay at once keeps the short trial.
    cardTrialDays:
      daysBetween(data.card_trial_days, 0, 365) ?? (noCard ? MEMBERSHIP_TRIAL_DAYS : DEFAULT_CARD_FREE_DAYS),
  };
}

const cardFlow = (trialDays) => ({ flow: CARD_TRIAL_FLOW, trialDays, reminderDays: [] });

function switchFlow(settings) {
  if (settings.cardRequired) return cardFlow(settings.cardTrialDays);
  return { flow: FREE_MONTH_FLOW, trialDays: settings.freeMonthDays, reminderDays: REMINDER_DAYS };
}

// The flow of a normal signup.
async function readPaywallSettings(clientDB) {
  return switchFlow(await readPaywallSwitch(clientDB));
}

// True when a free month needs a card. Never throws.
async function isCardRequired(clientDB) {
  try {
    return (await readPaywallSwitch(clientDB)).cardRequired;
  } catch (err) {
    console.warn('Could not read the paywall switch, asking for a card', err.message);
    return true;
  }
}

// Free days at checkout for a user with no offer of their own. Never throws.
async function defaultCardTrialDays(clientDB) {
  try {
    return (await readPaywallSwitch(clientDB)).cardTrialDays;
  } catch (err) {
    console.warn('Could not read the paywall switch, using one free month', err.message);
    return DEFAULT_CARD_FREE_DAYS;
  }
}

// The flow this user sees on the payment step.
async function getUserPaywallFlow(userId, { clientDB, adminDB, resolveUserCompany } = {}) {
  if (!userId || !clientDB) return cardFlow(DEFAULT_CARD_FREE_DAYS);
  try {
    const settings = await readPaywallSwitch(clientDB);
    if (typeof resolveUserCompany === 'function') {
      const company = await resolveUserCompany(userId, { clientDB, adminDB });
      const preset = company?.dietitian?.preset;
      if (preset) {
        return presetPaywallFlow(preset, {
          freeMonthFlow: FREE_MONTH_FLOW,
          cardTrialFlow: CARD_TRIAL_FLOW,
          reminderDays: REMINDER_DAYS,
          cardRequired: settings.cardRequired,
        });
      }
      if (company?.companyId && String(company.companyId) !== BETTERCHOICE_COMPANY_ID) {
        return cardFlow(settings.cardTrialDays);
      }
    }
    return switchFlow(settings);
  } catch (err) {
    console.warn('getUserPaywallFlow failed, asking for a card', err.message);
    return cardFlow(DEFAULT_CARD_FREE_DAYS);
  }
}

function isFreeMonthRow(row) {
  return row?.subscription_type === FREE_MONTH_SUBSCRIPTION_TYPE;
}

// State of the no-card free month for a clients / chat_users row, or null when the
// user is not on one. "expired" is true once the end date passed, even if the
// stored status still says trialing (the sweep has not run yet).
function freeMonthState(row, now = new Date()) {
  if (!isFreeMonthRow(row) || !row.subscription_expires_at) return null;
  const endsAt = new Date(row.subscription_expires_at);
  if (Number.isNaN(endsAt.getTime())) return null;
  const msLeft = endsAt.getTime() - now.getTime();
  return {
    trialEndsAt: endsAt.toISOString(),
    daysLeft: Math.max(0, Math.ceil(msLeft / DAY_MS)),
    expired: msLeft <= 0 || row.subscription_status === TRIAL_EXPIRED_STATUS,
  };
}

// When a free-month user pays before the month ends, the Stripe subscription starts
// trialing until the same end date so they are not charged early. Returns the unix
// trial_end, or null to charge right away.
function freeMonthCheckoutTrialEnd(row, now = new Date()) {
  const state = freeMonthState(row, now);
  if (!state || state.expired) return null;
  const endsAtMs = new Date(state.trialEndsAt).getTime();
  if (endsAtMs - now.getTime() < MIN_CHECKOUT_TRIAL_MS) return null;
  return Math.floor(endsAtMs / 1000);
}

function freeMonthEntitlement(trialDays, now = new Date()) {
  return {
    subscription_type: FREE_MONTH_SUBSCRIPTION_TYPE,
    subscription_status: 'trialing',
    subscription_expires_at: new Date(now.getTime() + trialDays * DAY_MS).toISOString(),
    updated_at: now.toISOString(),
  };
}

const expiredPatch = (now) => ({ subscription_status: TRIAL_EXPIRED_STATUS, updated_at: now.toISOString() });

// Marks one user's free month as ended in both databases.
async function expireFreeMonthForUser({ userId, userCode }, { clientDB, adminDB }, now = new Date()) {
  const patch = expiredPatch(now);
  const { error } = await clientDB
    .from('clients')
    .update(patch)
    .eq('user_id', userId)
    .eq('subscription_type', FREE_MONTH_SUBSCRIPTION_TYPE)
    .eq('subscription_status', 'trialing');
  if (error) console.warn('Could not expire free month on clients', error.message);
  if (adminDB && userCode) {
    const { error: chatErr } = await adminDB
      .from('chat_users')
      .update(patch)
      .eq('user_code', userCode)
      .eq('subscription_type', FREE_MONTH_SUBSCRIPTION_TYPE)
      .eq('subscription_status', 'trialing');
    if (chatErr) console.warn('Could not expire free month on chat_users', chatErr.message);
  }
}

// Ends every free month whose date passed, so the WhatsApp/Telegram bot sees it too
// for users who never open the app. Safe to run often and from several instances.
async function expireFreeMonths({ clientDB, adminDB }, now = new Date()) {
  const { data: rows, error } = await clientDB
    .from('clients')
    .select('user_id, user_code')
    .eq('subscription_type', FREE_MONTH_SUBSCRIPTION_TYPE)
    .eq('subscription_status', 'trialing')
    .lte('subscription_expires_at', now.toISOString())
    .limit(500);
  if (error) {
    console.warn('expireFreeMonths query failed', error.message);
    return 0;
  }
  for (const row of rows || []) {
    await expireFreeMonthForUser({ userId: row.user_id, userCode: row.user_code }, { clientDB, adminDB }, now);
  }
  return (rows || []).length;
}

// What the user did during the free month, for the lock screen and the countdown.
// Every part is best effort: a failed read leaves that number null.
async function loadFreeMonthProgress({ clientDB, adminDB, userId, userCode }) {
  const progress = { mealsLogged: null, daysLogged: null, weightChangeKg: null };
  if (!adminDB || !userCode) return progress;

  let since = null;
  try {
    const { data } = await clientDB.from('clients').select('app_trial_started_at').eq('user_id', userId).maybeSingle();
    since = data?.app_trial_started_at ? String(data.app_trial_started_at).slice(0, 10) : null;
  } catch (err) {
    console.warn('Could not read app_trial_started_at', err.message);
  }

  try {
    const { data: chatUser } = await adminDB.from('chat_users').select('id').eq('user_code', userCode).maybeSingle();
    if (chatUser?.id) {
      let query = adminDB.from('food_logs').select('log_date').eq('user_id', chatUser.id);
      if (since) query = query.gte('log_date', since);
      const { data: logs, error } = await query;
      if (!error && Array.isArray(logs)) {
        progress.mealsLogged = logs.length;
        progress.daysLogged = new Set(logs.map((l) => l.log_date).filter(Boolean)).size;
      }
    }
  } catch (err) {
    console.warn('Could not count free month meals', err.message);
  }

  try {
    let query = adminDB.from('weight_logs').select('weight_kg, measurement_date').eq('user_code', userCode);
    if (since) query = query.gte('measurement_date', since);
    const { data: weights, error } = await query.order('measurement_date', { ascending: true });
    const kgs = (!error && Array.isArray(weights) ? weights : [])
      .map((w) => Number(w.weight_kg))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (kgs.length >= 2) progress.weightChangeKg = Math.round((kgs[kgs.length - 1] - kgs[0]) * 10) / 10;
  } catch (err) {
    console.warn('Could not read free month weight change', err.message);
  }

  return progress;
}

module.exports = {
  loadFreeMonthProgress,
  FREE_MONTH_FLOW,
  CARD_TRIAL_FLOW,
  FREE_MONTH_SUBSCRIPTION_TYPE,
  TRIAL_EXPIRED_STATUS,
  DEFAULT_CARD_FREE_DAYS,
  readPaywallSettings,
  isCardRequired,
  defaultCardTrialDays,
  getUserPaywallFlow,
  isFreeMonthRow,
  freeMonthState,
  freeMonthCheckoutTrialEnd,
  freeMonthEntitlement,
  expireFreeMonthForUser,
  expireFreeMonths,
};
