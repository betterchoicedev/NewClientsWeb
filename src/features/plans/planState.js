/** What the plans page shows this person. Mirrors the app's own access rules. */

const ENTITLED = new Set(['trialing', 'active']);
const FAILED = new Set(['past_due', 'unpaid']);
// These only come after the questions in the app were answered.
const AFTER_QUESTIONS = new Set(['pending_payment', 'trial_expired', 'cancelled', 'canceled', 'incomplete_expired']);

/**
 * failed   the last payment did not go through: update the card, do not buy again
 * member   already paying
 * free     has access without paying (a free code, a gift): nothing to buy
 * setup    has not finished the questions in the app; paying now would skip them
 * plans    may buy
 */
export function planView(status, subscription) {
  const state = status?.subscriptionStatus || null;
  if (FAILED.has(state) || FAILED.has(subscription?.status)) return 'failed';
  if (subscription) return 'member';
  const onFreeMonth = Boolean(status?.freeMonth && !status.freeMonth.expired);
  if (ENTITLED.has(state)) return onFreeMonth ? 'plans' : 'free';
  if (status?.completed || AFTER_QUESTIONS.has(state)) return 'plans';
  return 'setup';
}

export function money(amount, hebrew) {
  const rounded = Math.round(Number(amount) * 100) / 100;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
  return hebrew ? `${text}$` : `$${text}`;
}

/** The day of the first charge, or null when the card is charged today. */
export function firstChargeDate(prices, now = new Date()) {
  const days = Number(prices?.trialDays);
  const exact = prices?.firstChargeAt ? new Date(prices.firstChargeAt) : null;
  if (exact && !Number.isNaN(exact.getTime()) && exact > now) return exact;
  if (!Number.isInteger(days) || days <= 0) return null;
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  return date;
}

/** The whole deal in one line, right under the button: how much, when, and how to stop it. */
export function chargeLine({ prices, plan, hebrew, now, percentOff }) {
  const yearly = plan === 'yearly';
  const amount = money(yearly ? prices.yearlyDollars : prices.monthlyDollars, hebrew);
  const first = firstChargeDate(prices, now);
  if (percentOff) {
    // Whether a discount also counts for the renewals is set in Stripe, so its page says the amounts.
    const day = first?.toLocaleDateString(hebrew ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', year: 'numeric' });
    return hebrew
      ? `${first ? `אין חיוב היום. ב-${day} נחייב` : 'היום נחייב'} ${amount} (דולר אמריקאי) פחות ${percentOff}%. המחיר המדויק, גם לחידושים, מופיע בעמוד התשלום. המנוי מתחדש בכל ${yearly ? 'שנה' : 'חודש'} עד לביטול בעמוד החשבון.`
      : `${first ? `No charge today. On ${day} we charge` : 'Today we charge'} ${amount} (US dollars) minus ${percentOff}%. The payment page shows the exact price, also for renewals. It renews every ${yearly ? 'year' : 'month'} until you cancel on your account page.`;
  }
  if (!first) {
    return hebrew
      ? `נחייב ${amount} (דולר אמריקאי) ${yearly ? 'לשנה' : 'לחודש'} היום, ושוב בכל ${yearly ? 'שנה' : 'חודש'} עד לביטול. אפשר לבטל בעמוד החשבון.`
      : `We charge ${amount} (US dollars) for the ${yearly ? 'year' : 'month'} today, and again every ${yearly ? 'year' : 'month'} until you cancel. Cancel anytime on your account page.`;
  }
  const day = first.toLocaleDateString(hebrew ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', year: 'numeric' });
  return hebrew
    ? `אין חיוב היום. ב-${day} נחייב ${amount} (דולר אמריקאי) ${yearly ? 'לשנה' : 'לחודש'}, ושוב בכל ${yearly ? 'שנה' : 'חודש'} עד לביטול. ביטול לפני כן בעמוד החשבון, ולא תחויבו.`
    : `No charge today. On ${day} we charge ${amount} (US dollars) for the ${yearly ? 'year' : 'month'}, and again every ${yearly ? 'year' : 'month'} until you cancel. Cancel before that on your account page and you pay nothing.`;
}
