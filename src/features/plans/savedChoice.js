// The plan and discount someone picked, kept in this tab: the payment page, Terms and a reload all
// leave the plans page, and coming back must not quietly drop their discount.
const KEY = 'bc_plan_choice';

export function saveChoice(userId, choice) {
  try {
    if (choice) sessionStorage.setItem(KEY, JSON.stringify({ userId, ...choice }));
    else sessionStorage.removeItem(KEY);
  } catch {
    // Storage is blocked: they pick again.
  }
}

export function savedChoice(userId) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY));
    if (!userId || saved?.userId !== userId) return null;
    const discount = saved.discount?.code && saved.discount.percentOff > 0 ? saved.discount : null;
    return { plan: saved.plan === 'monthly' ? 'monthly' : 'yearly', discount };
  } catch {
    return null;
  }
}
