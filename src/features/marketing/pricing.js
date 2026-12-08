// Shown on the landing page. The app reads live prices from Stripe
// (/api/stripe/membership-prices, login required), so keep these in sync by hand.
// Source: confirmed by the team 2026-10-11 ($15 monthly, $12/month on the yearly plan).
// Trial: the first month is free and a card is entered up front (paywall_settings flow "card_trial", 2026-12-08).
export const PRICING = {
  trialDays: 30,
  trialNeedsCard: true,
  monthly: 15,
  yearlyPerMonth: 12,
  currency: '$',
};
