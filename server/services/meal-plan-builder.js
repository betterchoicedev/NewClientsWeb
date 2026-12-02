// The one place this server talks to the meal-plan builder (a separate Cloud Run service).
//
// Calls carry a shared key in X-Internal-Key when MEAL_PLAN_INTERNAL_KEY is set (Secret
// Manager). The app builds through POST /api/meal-plan/build, which takes the user_code from
// the signed-in session.

const { CREATE_MEAL_PLAN_API_URL } = require('../utils/constants');

const INTERNAL_KEY_HEADER = 'X-Internal-Key';

// The builder's slowest real build so far took about 160 s. Cloud Run cuts this server's
// own requests at 300 s, so stop a little before that and answer with a clean error.
const BUILD_TIMEOUT_MS = 280 * 1000;

// A person builds a plan once at the end of onboarding. Five an hour leaves room for retries.
// In memory, per server instance.
const BUILD_WINDOW_MS = 60 * 60 * 1000;
const BUILD_MAX_PER_WINDOW = 5;
const MAX_TRACKED = 5000;

function builderHeaders(env = process.env) {
  const headers = { 'Content-Type': 'application/json' };
  const key = String(env.MEAL_PLAN_INTERNAL_KEY || '').trim();
  if (key) headers[INTERNAL_KEY_HEADER] = key;
  return headers;
}

function createBuildLimiter({ windowMs = BUILD_WINDOW_MS, max = BUILD_MAX_PER_WINDOW, now = () => Date.now() } = {}) {
  const hits = new Map(); // user_code -> { start, count }
  /** Counts one build for the user. Returns 0 when allowed, else the seconds to wait. */
  return function take(userCode) {
    const at = now();
    let entry = hits.get(userCode);
    if (!entry || at - entry.start >= windowMs) {
      if (hits.size >= MAX_TRACKED) hits.clear();
      entry = { start: at, count: 0 };
      hits.set(userCode, entry);
    }
    entry.count += 1;
    return entry.count > max ? Math.ceil((entry.start + windowMs - at) / 1000) : 0;
  };
}

/**
 * Ask the builder for a plan for one client. Resolves to { status, body } with the builder's
 * own status and JSON body, so a caller that used to talk to the builder sees the same answer.
 */
async function requestMealPlanBuild(userCode, { fetchImpl = fetch, env = process.env, timeoutMs = BUILD_TIMEOUT_MS } = {}) {
  let res;
  try {
    res = await fetchImpl(CREATE_MEAL_PLAN_API_URL, {
      method: 'POST',
      headers: builderHeaders(env),
      body: JSON.stringify({ user_code: userCode }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      status: timedOut ? 504 : 502,
      body: {
        error: timedOut ? 'Meal plan generation timed out' : 'Meal plan builder is unreachable',
        error_code: timedOut ? 'BUILD_TIMEOUT' : 'BUILDER_UNREACHABLE',
      },
    };
  }
  const body = await res.json().catch(() => null);
  if (body && typeof body === 'object') return { status: res.status, body };
  return { status: res.ok ? 502 : res.status, body: { error: 'Meal plan builder sent no JSON', error_code: 'BUILD_FAILED' } };
}

/**
 * Express handler for POST /api/meal-plan/build (behind requireAuth). The user_code comes from
 * the session, never from the request. Answers with the builder's own status and body:
 * { note, meals, totals } or { error, error_code }.
 */
function createBuildHandler({ requestBuild = requestMealPlanBuild, take = createBuildLimiter() } = {}) {
  return async function build(req, res) {
    const userCode = req.userCode;
    if (!userCode) return res.status(400).json({ error: 'No client profile for this account', error_code: 'USER_NOT_FOUND' });
    const waitSeconds = take(userCode);
    if (waitSeconds > 0) {
      res.set('Retry-After', String(waitSeconds));
      return res.status(429).json({ error: 'Too many meal plan builds. Please try again later.', error_code: 'TOO_MANY_BUILDS' });
    }
    try {
      const { status, body } = await requestBuild(userCode);
      res.set('Cache-Control', 'no-store');
      return res.status(status).json(body);
    } catch (error) {
      console.error('POST /api/meal-plan/build error:', error);
      return res.status(500).json({ error: 'Failed to build the meal plan', error_code: 'BUILD_FAILED' });
    }
  };
}

module.exports = {
  INTERNAL_KEY_HEADER,
  BUILD_TIMEOUT_MS,
  BUILD_WINDOW_MS,
  BUILD_MAX_PER_WINDOW,
  builderHeaders,
  createBuildLimiter,
  requestMealPlanBuild,
  createBuildHandler,
};
