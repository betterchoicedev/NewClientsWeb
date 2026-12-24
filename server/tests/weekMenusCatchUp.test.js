// Week menus that were promised but cut off are made again. Run: node tests/weekMenusCatchUp.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const { makeWeekMenus, catchUpWeekMenus, weekMenusOwed } = require('../services/meal-plan-week');
const { LEASE_MS, GRACE_MS, MAX_RUNS, newMark, readMark, claim, updateHeld } = require('../services/week-menu-mark');

for (const method of ['log', 'warn', 'error']) console[method] = () => {};

// ── In-memory Supabase stand-in ───────────────────────────────────────────────

let seq = 0;
/** onInsert(table, row) may throw to act like a server that stops at that point. */
function fakeDB(tables, { onInsert = null } = {}) {
  const from = (table) => {
    const q = { op: 'select', filters: [], payload: null };
    const run = () => {
      const rows = (tables[table] ||= []);
      const matches = (row) => q.filters.every(([col, val]) => row[col] === val);
      if (q.op === 'insert') {
        if (onInsert) onInsert(table, q.payload);
        rows.push({ updated_at: `u-${++seq}`, ...q.payload });
        return { data: null, error: null };
      }
      const hit = rows.filter(matches);
      if (q.op === 'update') hit.forEach((r) => Object.assign(r, q.payload, { updated_at: `u-${++seq}` }));
      if (q.op === 'delete') tables[table] = rows.filter((r) => !matches(r));
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const b = {
      select() { return b; },
      update(p) { q.op = 'update'; q.payload = p; return b; },
      insert(p) { q.op = 'insert'; q.payload = p; return b; },
      delete() { q.op = 'delete'; return b; },
      eq(col, val) { q.filters.push([col, val]); return b; },
      async maybeSingle() { return { data: run().data?.[0] || null, error: null }; },
      then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
    };
    return b;
  };
  return { from, tables };
}

const dish = (title, calories) => ({
  meal_title: title,
  nutrition: { calories, protein: 30, carbs: 40, fat: 15 },
  ingredients: [{ item: title, calories, protein: 30, carbs: 40, fat: 15, 'portionSI(gram)': 100 }],
});
const menu = (tag) => ({
  note: '',
  meals: ['Breakfast', 'Lunch', 'Dinner'].map((meal, i) => ({
    meal, main: dish(`${tag} main ${i}`, 600), alternative: dish(`${tag} other ${i}`, 600),
  })),
  totals: { calories: 1800, protein: 90, carbs: 120, fat: 45 },
});

const T0 = Date.parse('2026-12-23T10:00:00Z');
const at = (ms) => () => new Date(T0 + ms);
const ON = { MEAL_PLAN_WEEK_MENUS: 'on' };

let userSeq = 0;
/** One client with one saved plan. Each world has its own user code, because the service remembers whom it looked at. */
function world({ mark = newMark(new Date(T0).toISOString()), plan = {}, menuData = menu('A'), clientOptions, adminOptions } = {}) {
  const user = `U${++userSeq}`;
  const shared = { id: `plan-${user}`, user_code: user, meal_plan_name: 'Plan', daily_total_calories: 1800, active_days: null, updated_at: 'u-0' };
  const clientDB = fakeDB({
    client_meal_plans: [{ ...shared, original_meal_plan_id: shared.id, dietitian_id: null, dietitian_meal_plan: menuData, client_edited_meal_plan: null, active: true, ...plan }],
  }, clientOptions);
  const adminDB = fakeDB({
    meal_plans_and_schemas: [{ ...shared, record_type: 'meal_plan', status: 'active', schema: null, meal_plan: menuData, change_log: mark ? [mark] : [] }],
    chat_users: [{ user_code: user }],
  }, adminOptions);
  const calls = [];
  const requestVariant = async () => { calls.push(1); return menu(`V${calls.length}-${++seq}`); };
  const deps = { clientDB, adminDB, env: ON, allowed: async () => true, requestVariant };
  return {
    user, planId: shared.id, deps, calls,
    rows: () => clientDB.tables.client_meal_plans,
    chat: () => adminDB.tables.meal_plans_and_schemas,
    mark: () => readMark(adminDB.tables.meal_plans_and_schemas.find((r) => r.id === shared.id)),
    open: (ms, extra = {}) => catchUpWeekMenus(user, clientDB.tables.client_meal_plans.filter((p) => p.active), { ...deps, now: at(ms), ...extra }),
  };
}
const days = (rows) => rows.flatMap((r) => r.active_days || []).sort();
const FULL_WEEK = [0, 1, 2, 3, 4, 5, 6];

// ── Tests ─────────────────────────────────────────────────────────────────────

test('a new plan carries the note only when the switch allows the client', () => {
  assert.deepEqual(weekMenusOwed('U1', 'T', {}), {});
  assert.deepEqual(weekMenusOwed('U1', 'T', { MEAL_PLAN_WEEK_MENUS: 'U2' }), {});
  assert.deepEqual(weekMenusOwed('U1', 'T', ON), { change_log: [{ type: 'week_menus', state: 'waiting', at: 'T', runs: 0 }] });
});

test('a lost build is made again when the client opens the plan, and only once', async () => {
  const w = world();
  assert.deepEqual(await w.open(GRACE_MS - 1000), { skipped: 'not_owed' }); // its own build may still be starting
  const result = await w.open(GRACE_MS + 3 * 60 * 1000);
  assert.equal(result.menus, 3);
  assert.deepEqual(days(w.rows()), FULL_WEEK);
  assert.deepEqual(days(w.chat()), FULL_WEEK);
  assert.equal(w.mark().state, 'done');
  assert.equal(w.open(60 * 60 * 1000), null); // the first menu has weekdays now
  assert.equal(w.calls.length, 2);
});

test('a plan from before the feature has no note and is left alone, also with the switch on for everyone', async () => {
  const w = world({ mark: null });
  assert.deepEqual(await w.open(60 * 60 * 1000), { skipped: 'not_owed' });
  assert.equal(w.calls.length, 0);
  assert.equal(w.rows().length, 1);
});

test('nothing is looked up when the switch is off, for a dietitian plan or for an edited plan', () => {
  assert.equal(world().open(LEASE_MS, { env: {} }), null);
  assert.equal(world({ plan: { dietitian_id: 'd1' } }).open(LEASE_MS), null);
  assert.equal(world({ plan: { client_edited_meal_plan: menu('E') } }).open(LEASE_MS), null);
});

test('a plan the client imported never gets a week', async () => {
  const w = world({ menuData: { ...menu('A'), source: 'client_import' } });
  assert.deepEqual(await w.open(LEASE_MS), { skipped: 'imported_plan' });
  assert.equal(w.calls.length, 0);
});

test('two servers at once: one makes the week, the other steps back', async () => {
  const w = world();
  const first = await claim(w.deps.adminDB, w.planId, T0);
  assert.ok(first.token);
  const second = await makeWeekMenus(w.user, w.planId, { ...w.deps, now: at(1000) });
  assert.deepEqual(second, { skipped: 'running_elsewhere' });
  assert.equal(w.calls.length, 0);
});

test('two servers that read the same row: only one write wins', async () => {
  const w = world();
  const taken = await Promise.all([claim(w.deps.adminDB, w.planId, T0), claim(w.deps.adminDB, w.planId, T0)]);
  assert.equal(taken.filter((t) => t.token).length, 1);
});

test('a server that stopped is taken over after its time is up', async () => {
  const w = world();
  await claim(w.deps.adminDB, w.planId, T0);
  assert.deepEqual(await w.open(LEASE_MS - 1000), { skipped: 'not_owed' });
  assert.equal((await w.open(LEASE_MS + 3 * 60 * 1000)).menus, 3);
  assert.equal(w.mark().runs, 2);
});

test('a slow run that was taken over saves nothing', async () => {
  const w = world();
  const requestVariant = async () => {
    if (!w.calls.length) await claim(w.deps.adminDB, w.planId, T0 + LEASE_MS + 1); // another server takes over
    w.calls.push(1);
    return menu(`S${w.calls.length}`);
  };
  const result = await makeWeekMenus(w.user, w.planId, { ...w.deps, requestVariant, now: at(0) });
  assert.deepEqual(result, { skipped: 'running_elsewhere' });
  assert.equal(w.rows().length, 1);
  assert.equal(w.chat().length, 1);
  assert.equal(w.mark().state, 'running'); // still the other server's
});

/** The state a stopped server leaves: menu 2 saved in one or both databases, no weekdays on menu 1. */
async function halfSaved(w, { alsoClient, runs = 0 }) {
  for (let i = 0; i < runs; i += 1) w.mark().runs = runs;
  const held = await claim(w.deps.adminDB, w.planId, T0);
  await updateHeld(w.deps.adminDB, w.planId, held.token, { menu_ids: ['half-2', 'half-3'] });
  const row = { id: 'half-2', user_code: w.user, active_days: [1, 4] };
  w.chat().push({ ...row, status: 'active' });
  if (alsoClient) w.rows().push({ ...row, original_meal_plan_id: 'half-2', dietitian_id: null, active: true, dietitian_meal_plan: menu('H') });
}

test('a server that stopped between two saves: its leftovers are cleared and the week is made', async () => {
  for (const alsoClient of [false, true]) {
    const w = world();
    await halfSaved(w, { alsoClient });
    assert.equal((await w.open(LEASE_MS + 1000)).menus, 3);
    assert.equal(w.rows().length, 3);
    assert.equal(w.chat().length, 3);
    assert.equal(w.rows().some((r) => r.id === 'half-2'), false);
    assert.deepEqual(days(w.chat()), FULL_WEEK);
    assert.equal(w.mark().state, 'done');
  }
});

test('leftovers are cleared even when no tries are left', async () => {
  const w = world();
  await halfSaved(w, { alsoClient: true, runs: MAX_RUNS - 1 });
  await w.open(LEASE_MS + 1000);
  assert.deepEqual(w.rows().map((r) => r.id), [w.planId]);
  assert.deepEqual(w.chat().map((r) => r.id), [w.planId]);
  assert.equal(w.mark().state, 'gave_up');
  assert.equal(w.calls.length, 0);
});

test('only the plans the stopped run made are cleared', async () => {
  const w = world();
  await halfSaved(w, { alsoClient: true });
  w.rows().push({ id: 'old', user_code: w.user, active: false });
  w.rows().push({ id: 'half-3', user_code: 'someone-else', active: true });
  await w.open(LEASE_MS + 1000);
  assert.ok(w.rows().some((r) => r.id === 'old'));
  assert.ok(w.rows().some((r) => r.id === 'half-3' && r.user_code === 'someone-else'));
});

test('menus that never pass stop after a fixed number of runs', async () => {
  const w = world();
  const requestVariant = async () => { w.calls.push(1); return { meals: [] }; };
  for (let i = 1; i <= MAX_RUNS + 3; i += 1) await w.open(i * 60 * 60 * 1000, { requestVariant });
  assert.equal(w.mark().state, 'gave_up');
  assert.equal(w.calls.length, MAX_RUNS * 4); // two menus, two tries each
  assert.equal(w.rows().length, 1);
});

test('a save that fails is taken back out and tried again on a later visit', async () => {
  let broken = true;
  const w = world({ clientOptions: { onInsert: () => { if (broken) throw new Error('database down'); } } });
  assert.deepEqual(await w.open(LEASE_MS), { skipped: 'failed' });
  assert.equal(w.chat().length, 1);
  assert.equal(w.mark().state, 'waiting');
  broken = false;
  assert.equal((await w.open(2 * LEASE_MS)).menus, 3);
});
