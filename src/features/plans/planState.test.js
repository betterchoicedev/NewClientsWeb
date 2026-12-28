import { chargeLine, firstChargeDate, planView } from './planState';
import { afterLoginPath, rememberAfterLogin } from '../../lib/afterLogin';

const month = { expired: false };

test.each([
  ['new account, questions not answered', { subscriptionStatus: null, completed: false }, null, 'setup'],
  ['an unknown state is not sold to', { subscriptionStatus: 'none', completed: false }, null, 'setup'],
  ['waiting for payment at the end of sign-up', { subscriptionStatus: 'pending_payment', completed: false }, null, 'plans'],
  ['during the free month', { subscriptionStatus: 'trialing', completed: true, freeMonth: month }, null, 'plans'],
  ['free month ended', { subscriptionStatus: 'trial_expired', completed: true, freeMonth: { expired: true } }, null, 'plans'],
  ['cancelled and over', { subscriptionStatus: 'cancelled', completed: true }, null, 'plans'],
  ['paid during the free month', { subscriptionStatus: 'trialing', completed: true, freeMonth: month }, { status: 'trialing' }, 'member'],
  ['paying', { subscriptionStatus: 'active', completed: true }, { status: 'active' }, 'member'],
  ['cancelled, still inside the paid time', { subscriptionStatus: 'active', completed: true }, { status: 'active', cancelAtPeriodEnd: true }, 'member'],
  ['free access', { subscriptionStatus: 'active', completed: true }, null, 'free'],
  ['payment failed', { subscriptionStatus: 'past_due', completed: true }, { status: 'past_due' }, 'failed'],
])('%s', (_name, status, subscription, expected) => {
  expect(planView(status, subscription)).toBe(expected);
});

const prices = { monthlyDollars: 15, yearlyDollars: 144, yearlyPerMonthDollars: 12, savingsDollars: 36 };
const now = new Date('2026-12-28T10:00:00Z');

test('no free days: the full amount, today', () => {
  expect(chargeLine({ prices: { ...prices, trialDays: 0 }, plan: 'yearly', hebrew: false, now })).toMatch(/^We charge \$144 \(US dollars\) for the year today/);
  expect(chargeLine({ prices: { ...prices, trialDays: 0 }, plan: 'monthly', hebrew: true, now })).toMatch(/^נחייב 15\$ .*לחודש היום/);
});

test('the server\'s exact date wins over counting days', () => {
  const offer = { ...prices, trialDays: 9, firstChargeAt: '2027-01-07T08:00:00Z' };
  expect(firstChargeDate(offer, now).toISOString()).toBe('2027-01-07T08:00:00.000Z');
  expect(chargeLine({ prices: offer, plan: 'yearly', hebrew: false, now })).toMatch(/^No charge today\. On Jan 7, 2027 we charge \$144/);
});

test('a date already gone means the card is charged today', () => {
  expect(firstChargeDate({ trialDays: 0, firstChargeAt: '2026-12-27T08:00:00Z' }, now)).toBeNull();
});

test('signing in returns to the plans, and never to an address from outside', () => {
  rememberAfterLogin('/plans');
  expect(afterLoginPath()).toBe('/plans');
  rememberAfterLogin('https://evil.example');
  expect(afterLoginPath()).toBe('/account');
  rememberAfterLogin('/plans');
  rememberAfterLogin(undefined);
  expect(afterLoginPath()).toBe('/account');
});
