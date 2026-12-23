// Run: node --test tests/clientPlanEdits.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadOwnPlan, saveClientEditToChat, clearClientEditInChat } = require('../services/client-plan-edits');

// ── In-memory Supabase stand-in (same shape as mealPlanWeek.test.js) ──────────
let idSeq = 0;
function fakeDB(tables = {}) {
  const from = (table) => {
    const q = { op: 'select', filters: [], payload: null };
    const rows = () => (tables[table] ||= []);
    const matches = (row) => q.filters.every((f) => f(row));
    const run = () => {
      if (q.op === 'insert') {
        const list = (Array.isArray(q.payload) ? q.payload : [q.payload]).map((r) => ({ id: r.id || `row-${++idSeq}`, ...r }));
        rows().push(...list);
        return { data: list, error: null };
      }
      const hit = rows().filter(matches);
      if (q.op === 'update') { hit.forEach((r) => Object.assign(r, q.payload)); return { data: null, error: null }; }
      if (q.op === 'delete') { tables[table] = rows().filter((r) => !matches(r)); return { data: null, error: null }; }
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const b = {
      select() { return b; },
      update(patch) { q.op = 'update'; q.payload = patch; return b; },
      insert(payload) { q.op = 'insert'; q.payload = payload; return b; },
      delete() { q.op = 'delete'; return b; },
      eq(col, val) { q.filters.push((r) => r[col] === val); return b; },
      neq(col, val) { q.filters.push((r) => r[col] !== val); return b; },
      order() { return b; },
      limit() { return b; },
      async maybeSingle() { const { data } = run(); return { data: data?.[0] || null, error: null }; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return b;
  };
  return { from, tables };
}

const ORIGINAL_MENU = { meals: [{ meal: 'Lunch', main: { meal_title: 'Chicken' } }] };
const EDITED_MENU = { meals: [{ meal: 'Lunch', main: { meal_title: 'Fish' } }] };
const EDITED_AGAIN = { meals: [{ meal: 'Lunch', main: { meal_title: 'Tofu' } }] };

/** A plan the dietitian site activated: the client row points back to the dietitian's row. */
function dietitianWorld() {
  const clientDB = fakeDB({
    client_meal_plans: [{
      id: 'client-1', user_code: 'U1', original_meal_plan_id: 'diet-1', meal_plan_name: 'Plan',
      dietitian_id: 'D1', active_days: null, active: true,
    }],
  });
  const adminDB = fakeDB({
    meal_plans_and_schemas: [{
      id: 'diet-1', record_type: 'meal_plan', user_code: 'U1', meal_plan_name: 'Plan', status: 'active',
      meal_plan: ORIGINAL_MENU, schema: { s: 1 }, change_log: [],
    }],
  });
  return { clientDB, adminDB };
}

const chatRows = (adminDB) => adminDB.tables.meal_plans_and_schemas;
const active = (adminDB) => chatRows(adminDB).filter((r) => r.status === 'active');

test('loadOwnPlan: only the owner gets the plan', async () => {
  const { clientDB } = dietitianWorld();
  assert.equal((await loadOwnPlan(clientDB, 'client-1', 'U1')).id, 'client-1');
  assert.equal(await loadOwnPlan(clientDB, 'client-1', 'SOMEONE_ELSE'), null);
  assert.equal(await loadOwnPlan(clientDB, 'client-1', null), null);
  assert.equal(await loadOwnPlan(clientDB, 'missing', 'U1'), null);
});

test('a hand edit reaches the Chat DB as one copy; the original is kept, retired', async () => {
  const { clientDB, adminDB } = dietitianWorld();
  const plan = await loadOwnPlan(clientDB, 'client-1', 'U1');
  assert.equal(await saveClientEditToChat({ adminDB, plan, menu: EDITED_MENU, now: 'T1' }), 'copied');

  const original = chatRows(adminDB).find((r) => r.id === 'diet-1');
  assert.equal(original.status, 'expired');
  assert.deepEqual(original.meal_plan, ORIGINAL_MENU, 'the original menu is never overwritten');

  assert.equal(active(adminDB).length, 1);
  const copy = active(adminDB)[0];
  assert.deepEqual(copy.meal_plan, EDITED_MENU);
  assert.equal(copy.dietitian_id, 'D1');
  assert.deepEqual(copy.schema, { s: 1 });
  assert.deepEqual(copy.change_log, [{ type: 'client_edit', edit_of: 'diet-1', at: 'T1' }]);
});

test('a second edit updates the same copy (never a second active row)', async () => {
  const { clientDB, adminDB } = dietitianWorld();
  const plan = await loadOwnPlan(clientDB, 'client-1', 'U1');
  await saveClientEditToChat({ adminDB, plan, menu: EDITED_MENU });
  assert.equal(await saveClientEditToChat({ adminDB, plan, menu: EDITED_AGAIN }), 'updated');
  assert.equal(active(adminDB).length, 1);
  assert.deepEqual(active(adminDB)[0].meal_plan, EDITED_AGAIN);
  assert.equal(chatRows(adminDB).length, 2);
});

test('reset deletes the copy and brings the original back', async () => {
  const { clientDB, adminDB } = dietitianWorld();
  const plan = await loadOwnPlan(clientDB, 'client-1', 'U1');
  await saveClientEditToChat({ adminDB, plan, menu: EDITED_MENU });
  assert.equal(await clearClientEditInChat({ adminDB, plan }), 'restored');
  assert.deepEqual(chatRows(adminDB).map((r) => [r.id, r.status]), [['diet-1', 'active']]);
  assert.deepEqual(chatRows(adminDB)[0].meal_plan, ORIGINAL_MENU);
});

test('reset with no edit in the Chat DB never deletes the original (old bug)', async () => {
  const { clientDB, adminDB } = dietitianWorld();
  const plan = await loadOwnPlan(clientDB, 'client-1', 'U1');
  await clearClientEditInChat({ adminDB, plan });
  assert.deepEqual(chatRows(adminDB).map((r) => [r.id, r.status]), [['diet-1', 'active']]);
});

test('AI plans (same id in both databases) work the same way', async () => {
  const clientDB = fakeDB({
    client_meal_plans: [{ id: 'ai-1', user_code: 'U1', original_meal_plan_id: 'ai-1', meal_plan_name: 'AI plan', dietitian_id: null, active: true }],
  });
  const adminDB = fakeDB({
    meal_plans_and_schemas: [{ id: 'ai-1', record_type: 'meal_plan', user_code: 'U1', meal_plan_name: 'AI plan', status: 'active', meal_plan: ORIGINAL_MENU, change_log: [] }],
  });
  const plan = await loadOwnPlan(clientDB, 'ai-1', 'U1');
  await saveClientEditToChat({ adminDB, plan, menu: EDITED_MENU });
  assert.equal(active(adminDB).length, 1);
  assert.notEqual(active(adminDB)[0].id, 'ai-1');
  await clearClientEditInChat({ adminDB, plan });
  assert.deepEqual(chatRows(adminDB).map((r) => [r.id, r.status]), [['ai-1', 'active']]);
});

test('other week menus of the same client are left alone', async () => {
  const clientDB = fakeDB({
    client_meal_plans: [
      { id: 'm1', user_code: 'U1', original_meal_plan_id: 'm1', meal_plan_name: 'Plan', active_days: [0, 3, 5], active: true },
      { id: 'm2', user_code: 'U1', original_meal_plan_id: 'm2', meal_plan_name: 'Plan (menu 2)', active_days: [1, 4], active: true },
    ],
  });
  const adminDB = fakeDB({
    meal_plans_and_schemas: [
      { id: 'm1', record_type: 'meal_plan', user_code: 'U1', meal_plan_name: 'Plan', status: 'active', meal_plan: ORIGINAL_MENU, change_log: [] },
      { id: 'm2', record_type: 'meal_plan', user_code: 'U1', meal_plan_name: 'Plan (menu 2)', status: 'active', meal_plan: ORIGINAL_MENU, change_log: [] },
    ],
  });
  const plan = await loadOwnPlan(clientDB, 'm2', 'U1');
  await saveClientEditToChat({ adminDB, plan, menu: EDITED_MENU });
  await clearClientEditInChat({ adminDB, plan });
  assert.deepEqual(chatRows(adminDB).map((r) => [r.id, r.status]), [['m1', 'active'], ['m2', 'active']]);
});

test('a copy made before the marker existed is still found by reset', async () => {
  const { clientDB, adminDB } = dietitianWorld();
  chatRows(adminDB)[0].status = 'expired';
  chatRows(adminDB).push({ id: 'old-copy', record_type: 'meal_plan', user_code: 'U1', meal_plan_name: 'Plan', status: 'active', meal_plan: EDITED_MENU, change_log: [] });
  const plan = await loadOwnPlan(clientDB, 'client-1', 'U1');
  await clearClientEditInChat({ adminDB, plan });
  assert.deepEqual(chatRows(adminDB).map((r) => [r.id, r.status]), [['diet-1', 'active']]);
});

test('a Chat row of another client is never touched', async () => {
  const { clientDB, adminDB } = dietitianWorld();
  chatRows(adminDB)[0].user_code = 'U2';
  const plan = await loadOwnPlan(clientDB, 'client-1', 'U1');
  assert.equal(await saveClientEditToChat({ adminDB, plan, menu: EDITED_MENU }), 'skipped');
  assert.equal(chatRows(adminDB).length, 1);
  assert.equal(chatRows(adminDB)[0].status, 'active');
});
