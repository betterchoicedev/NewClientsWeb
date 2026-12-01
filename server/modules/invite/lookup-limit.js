// A small per-caller limit for the public invite-code lookup, so codes cannot be guessed
// in bulk. In memory, per server instance: enough to make guessing slow, with no new dependency.
// The landing page needs one lookup per visit; 30 a minute is far above real use.

const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 30;
const MAX_TRACKED = 5000;

function callerOf(req) {
  // Cloud Run puts the real caller first in X-Forwarded-For.
  const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.ip || req.socket?.remoteAddress || 'unknown';
}

function createLookupLimiter({
  windowMs = WINDOW_MS, max = MAX_PER_WINDOW, now = () => Date.now(),
  message = 'Too many code lookups. Please try again in a minute.', code = 'too_many_lookups',
} = {}) {
  const hits = new Map(); // caller -> { start, count }
  return function lookupLimiter(req, res, next) {
    const at = now();
    const key = callerOf(req);
    let entry = hits.get(key);
    if (!entry || at - entry.start >= windowMs) {
      if (hits.size >= MAX_TRACKED) hits.clear();
      entry = { start: at, count: 0 };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.start + windowMs - at) / 1000)));
      return res.status(429).json({ error: message, message, code });
    }
    return next();
  };
}

module.exports = { createLookupLimiter, callerOf, WINDOW_MS, MAX_PER_WINDOW };
