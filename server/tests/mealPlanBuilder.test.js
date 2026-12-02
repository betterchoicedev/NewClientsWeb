// Run: node --test tests/mealPlanBuilder.test.js
// Calls to the meal-plan builder carry the internal key when it is configured, and the app
// builds through a signed-in route that takes the client from the session.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  INTERNAL_KEY_HEADER,
  BUILD_MAX_PER_WINDOW,
  builderHeaders,
  createBuildLimiter,
  requestMealPlanBuild,
  createBuildHandler,
} = require('../services/meal-plan-builder');
const { CREATE_MEAL_PLAN_API_URL } = require('../utils/constants');

const PLAN = { note: '', meals: [{ meal: 'Breakfast' }], totals: { calories: 500 } };

function fakeRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}
const jsonResponse = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('the key is sent when it is configured, and only then', () => {
  assert.deepEqual(builderHeaders({}), { 'Content-Type': 'application/json' });
  assert.deepEqual(builderHeaders({ MEAL_PLAN_INTERNAL_KEY: '  ' }), { 'Content-Type': 'application/json' });
  assert.equal(builderHeaders({ MEAL_PLAN_INTERNAL_KEY: ' k1\n' })[INTERNAL_KEY_HEADER], 'k1');
});

test('a build posts the user_code and the key to the builder and returns its answer unchanged', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return jsonResponse(200, PLAN); };
  const out = await requestMealPlanBuild('ABC123', { fetchImpl, env: { MEAL_PLAN_INTERNAL_KEY: 'k1' } });
  assert.deepEqual(out, { status: 200, body: PLAN });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, CREATE_MEAL_PLAN_API_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers[INTERNAL_KEY_HEADER], 'k1');
  assert.deepEqual(JSON.parse(calls[0].init.body), { user_code: 'ABC123' });
});

test('errors from the builder pass through with their status and error_code', async () => {
  const body = { error: 'Client has no usable meal_plan_structure', error_code: 'MISSING_MEAL_STRUCTURE' };
  const out = await requestMealPlanBuild('ABC123', { fetchImpl: async () => jsonResponse(422, body), env: {} });
  assert.deepEqual(out, { status: 422, body });
});

test('a timeout, an unreachable builder and a non-JSON answer become clean errors', async () => {
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  assert.deepEqual(await requestMealPlanBuild('A', { fetchImpl: async () => { throw timeout; }, env: {} }),
    { status: 504, body: { error: 'Meal plan generation timed out', error_code: 'BUILD_TIMEOUT' } });
  assert.equal((await requestMealPlanBuild('A', { fetchImpl: async () => { throw new Error('ECONNRESET'); }, env: {} })).status, 502);
  const notJson = { ok: true, status: 200, json: async () => { throw new Error('bad json'); } };
  assert.deepEqual(await requestMealPlanBuild('A', { fetchImpl: async () => notJson, env: {} }),
    { status: 502, body: { error: 'Meal plan builder sent no JSON', error_code: 'BUILD_FAILED' } });
});

test('the route builds for the signed-in client only: the user_code in the request is ignored', async () => {
  const asked = [];
  const handler = createBuildHandler({ requestBuild: async (code) => { asked.push(code); return { status: 200, body: PLAN }; }, take: () => 0 });
  const res = fakeRes();
  await handler({ userCode: 'MINE01', body: { user_code: 'OTHER9', userCode: 'OTHER9' }, query: { user_code: 'OTHER9' } }, res);
  assert.deepEqual(asked, ['MINE01']);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, PLAN);
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('an account without a client profile gets 400 and the builder is not called', async () => {
  let called = false;
  const handler = createBuildHandler({ requestBuild: async () => { called = true; return { status: 200, body: PLAN }; }, take: () => 0 });
  const res = fakeRes();
  await handler({ userCode: null }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error_code, 'USER_NOT_FOUND');
  assert.equal(called, false);
});

test('the limiter allows 5 builds an hour per client, then says how long to wait', () => {
  let at = 1_000_000;
  const take = createBuildLimiter({ now: () => at });
  for (let i = 0; i < BUILD_MAX_PER_WINDOW; i++) assert.equal(take('A'), 0);
  assert.equal(take('A'), 3600);
  assert.equal(take('B'), 0, 'another client is not affected');
  at += 30 * 60 * 1000;
  assert.equal(take('A'), 1800);
  at += 30 * 60 * 1000;
  assert.equal(take('A'), 0, 'a new hour starts a new count');
});

test('over the limit the route answers 429 with Retry-After and does not call the builder', async () => {
  let called = false;
  const handler = createBuildHandler({ requestBuild: async () => { called = true; return { status: 200, body: PLAN }; }, take: () => 120 });
  const res = fakeRes();
  await handler({ userCode: 'MINE01' }, res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['Retry-After'], '120');
  assert.equal(res.body.error_code, 'TOO_MANY_BUILDS');
  assert.equal(called, false);
});

test('an unexpected failure is a 500 with no detail leaked', async () => {
  const handler = createBuildHandler({ requestBuild: async () => { throw new Error('secret detail'); }, take: () => 0 });
  const res = fakeRes();
  const original = console.error; console.error = () => {};
  try { await handler({ userCode: 'MINE01' }, res); } finally { console.error = original; }
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'Failed to build the meal plan', error_code: 'BUILD_FAILED' });
});
