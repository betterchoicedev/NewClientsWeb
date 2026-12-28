import { apiFetch } from '../../lib/apiClient';

const post = (path, body) => apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
const opened = (status) =>
  Boolean(status && (status.subscriptionStatus === 'active' || status.subscriptionStatus === 'trialing' || status.completed));
// Only an answer about the code itself means "try the next kind"; anything else is our problem, not theirs.
const refused = (error) => error?.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 429;

/**
 * Tries a code as each kind in turn, in the same order as the app's payment screen:
 * access code, free code, discount, coach. A wrong code is refused by every step.
 */
export async function applyCode(rawCode, companyId) {
  const code = rawCode.trim().toUpperCase();
  if (!code) return { kind: 'invalid' };

  try {
    if (opened(await post('/api/onboarding/redeem-access-code', { code }))) return { kind: 'unlocked' };
  } catch (error) {
    if (!refused(error)) return { kind: 'network' };
  }

  try {
    const promo = await post('/api/onboarding/validate-promo', { code, companyId });
    if (promo?.valid && promo.type === 'bypass') {
      const status = await post('/api/onboarding/apply-bypass-promo', { code, companyId });
      return opened(status) ? { kind: 'unlocked' } : { kind: 'invalid' };
    }
    const percentOff = Number(promo?.percentageOff);
    if (promo?.valid && promo.type === 'discount' && percentOff > 0 && percentOff <= 100) {
      return { kind: 'discount', code: promo.code || code, percentOff };
    }
  } catch (error) {
    if (!refused(error)) return { kind: 'network' };
  }

  try {
    const claim = await post('/api/my-dietitian/claim-code', { code, source: 'typed', platform: 'web' });
    if (claim?.invite) return { kind: 'coach', coachName: claim.invite.dietitian?.name?.trim() || null };
  } catch (error) {
    if (!refused(error)) return { kind: 'network' };
  }
  return { kind: 'invalid' };
}
