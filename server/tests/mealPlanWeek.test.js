// Run: node --test tests/mealPlanWeek.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  WEEK_LAYOUTS,
  weekMenusEnabledFor,
  dishTitles,
  tidyVariant,
  replaceOffDishes,
  checkVariant,
  weekLayout,
  buildWeekVariantPrompt,
  makeWeekMenus,
  scheduleWeekMenus,
  hideWeekMenusBehindDietitianPlan,
} = require('../services/meal-plan-week');
const { createAndSaveOnboardingMealPlanForUser } = require('../services/ai.service');

// Quiet: on Node 20 a lot of console output can break the test runner's own messages
// ("Unable to deserialize cloned data"), which failed the deploy of a passing file.
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

// ── In-memory Supabase stand-in (same shape as mealPlanRegeneration.test.js) ──

let idSeq = 0;
function fakeDB(tables = {}, { failInsertInto = null } = {}) {
  const from = (table) => {
    const q = { op: 'select', filters: [], payload: null };
    const rows = () => (tables[table] ||= []);
    const matches = (row) => q.filters.every((f) => f(row));
    const run = () => {
      if (q.op === 'insert') {
        if (failInsertInto === table) return { data: null, error: new Error(`insert into ${table} failed`) };
        const list = (Array.isArray(q.payload) ? q.payload : [q.payload]).map((r) => ({
          id: r.id || `row-${++idSeq}`,
          created_at: r.created_at || new Date().toISOString(),
          ...r,
        }));
        rows().push(...list);
        return { data: list.map((r) => ({ ...r })), error: null };
      }
      const hit = rows().filter(matches);
      if (q.op === 'update') {
        // Like the real table: every update moves updated_at, and .select() returns the changed rows.
        hit.forEach((r) => Object.assign(r, q.payload, { updated_at: `u-${++idSeq}` }));
        return { data: hit.map((r) => ({ ...r })), error: null };
      }
      if (q.op === 'delete') {
        tables[table] = rows().filter((r) => !matches(r));
        return { data: null, error: null };
      }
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
      async single() { const { data } = run(); return { data: data?.[0] || null, error: null }; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return b;
  };
  return { from, tables };
}

// ── Menus ─────────────────────────────────────────────────────────────────────

// Protein, carbs and fat that add up to the calories.
const macros = (calories) => ({ protein: calories / 16, carbs: calories / 8, fat: calories / 36 });
const ing = (item, calories, { protein, carbs, fat } = macros(calories)) => ({
  UPC: null, item, calories, protein, carbs, fat, 'portionSI(gram)': 100, 'brand of pruduct': '', household_measure: '1 serving',
});
const dish = (mealName, title, calories, items = [title]) => ({
  meal_name: mealName,
  meal_title: title,
  main_protein_source: items[0],
  nutrition: { calories, ...macros(calories) },
  ingredients: items.map((item) => ing(item, calories / items.length)),
});
/** A 4-meal, 2000 kcal menu. `titles` = [[main, alternative] × 4]. */
function menu(titles, { calories = [400, 700, 600, 300], names = ['Breakfast', 'Lunch', 'Dinner', 'Snack'] } = {}) {
  const meals = names.map((name, i) => ({
    meal: name,
    main: dish(name, titles[i][0], calories[i]),
    alternative: dish(name, titles[i][1], calories[i]),
  }));
  return { note: '', meals, totals: { calories: calories.reduce((a, b) => a + b, 0), protein: 120, carbs: 160, fat: 60 } };
}

const MENU_A = menu([
  ['Omelette with toast', 'Yogurt bowl'],
  ['Chicken with rice', 'Tuna salad'],
  ['Salmon and potatoes', 'Turkey wrap'],
  ['Apple and almonds', 'Cottage cheese'],
]);
const MENU_B = menu([
  ['Shakshuka', 'Oat porridge'],
  ['Beef stir fry', 'Lentil soup'],
  ['Baked cod with quinoa', 'Chicken salad'],
  ['Banana and walnuts', 'Hummus and carrots'],
]);
const MENU_C = menu([
  ['Avocado toast with egg', 'Granola and milk'],
  ['Turkey meatballs with pasta', 'Chickpea bowl'],
  ['Tofu and vegetables', 'Egg salad sandwich'],
  ['Pear and cheese', 'Rice cakes with tahini'],
]);

const basePlanRow = (over = {}) => ({
  id: 'plan-a', user_code: 'U1', original_meal_plan_id: 'plan-a', dietitian_id: null,
  meal_plan_name: "Dana's Meal Plan", dietitian_meal_plan: MENU_A, client_edited_meal_plan: null,
  active: true, active_days: null, daily_total_calories: 2000, macros_target: { protein: '120g', carbs: '160g', fat: '60g' },
  ...over,
});
const chatPlanRow = (over = {}) => ({
  id: 'plan-a', record_type: 'meal_plan', user_code: 'U1', meal_plan_name: "Dana's Meal Plan",
  schema: [{ meal: 'Breakfast' }], meal_plan: MENU_A, status: 'active', active_days: null, ...over,
});
function world({ plans = [basePlanRow()], chatPlans = [chatPlanRow()], allergies = [], failInsertInto = null } = {}) {
  const clientDB = fakeDB({ client_meal_plans: plans }, { failInsertInto: failInsertInto === 'client' ? 'client_meal_plans' : null });
  const adminDB = fakeDB({
    meal_plans_and_schemas: chatPlans,
    chat_users: [{ user_code: 'U1', food_allergies: allergies, user_language: 'english' }],
  });
  return { clientDB, adminDB };
}
/** Hands out the given menus in order and records what it was asked. */
function modelReturning(...menus) {
  const calls = [];
  const requestVariant = async (input) => {
    calls.push(input);
    const next = menus[calls.length - 1];
    if (next instanceof Error) throw next;
    return next;
  };
  return { requestVariant, calls };
}
const daysOf = (db, table, id) => db.tables[table].find((r) => r.id === id)?.active_days ?? null;

// ── Switch ────────────────────────────────────────────────────────────────────

test('the switch: off by default, on for everyone, or a list of user codes', () => {
  assert.equal(weekMenusEnabledFor('U1', {}), false);
  assert.equal(weekMenusEnabledFor('U1', { MEAL_PLAN_WEEK_MENUS: 'off' }), false);
  assert.equal(weekMenusEnabledFor('U1', { MEAL_PLAN_WEEK_MENUS: 'on' }), true);
  assert.equal(weekMenusEnabledFor('U1', { MEAL_PLAN_WEEK_MENUS: ' u1 , X9 ' }), true);
  assert.equal(weekMenusEnabledFor('U2', { MEAL_PLAN_WEEK_MENUS: 'u1,x9' }), false);
  assert.equal(weekMenusEnabledFor('', { MEAL_PLAN_WEEK_MENUS: 'u1' }), false);
});

test('scheduleWeekMenus does nothing when the switch is off', () => {
  let scheduled = 0;
  const started = scheduleWeekMenus('U1', 'plan-a', { env: {}, schedule: () => { scheduled += 1; } });
  assert.equal(started, false);
  assert.equal(scheduled, 0);
});

// ── Week layout ───────────────────────────────────────────────────────────────

test('layouts cover all seven days once, and menus do not fall on two days in a row', () => {
  for (const count of [2, 3]) {
    const layout = weekLayout(count);
    assert.equal(layout.length, count);
    assert.deepEqual(layout.flat().sort(), [0, 1, 2, 3, 4, 5, 6]);
    const repeats = [];
    for (const days of layout) {
      for (const d of days) if (days.includes((d + 1) % 7)) repeats.push(d);
    }
    // Two menus over seven days must meet once; it is Saturday → Sunday. Three never meet.
    assert.deepEqual(repeats, count === 2 ? [6] : []);
  }
  assert.equal(weekLayout(1), null);
  assert.equal(WEEK_LAYOUTS[3][0].length, 3); // the client's own menu gets the most days
});

// ── Checks on a new menu ──────────────────────────────────────────────────────

test('tidyVariant keeps the base meal names, sums each dish from its ingredients and totals from the mains', () => {
  const raw = menu(
    [['Shakshuka', 'Oat porridge'], ['Beef stir fry', 'Lentil soup'], ['Baked cod', 'Chicken salad'], ['Banana', 'Hummus']],
    { names: ['Morning', 'Noon', 'Evening', 'Extra'] },
  );
  raw.meals[0].main.nutrition = { calories: 999, protein: 1, carbs: 1, fat: 1 }; // wrong on purpose
  raw.totals = { calories: 5, protein: 5, carbs: 5, fat: 5 };
  const out = tidyVariant(raw, MENU_A);
  assert.deepEqual(out.meals.map((m) => m.meal), ['Breakfast', 'Lunch', 'Dinner', 'Snack']);
  assert.equal(out.meals[0].main.nutrition.calories, 400);
  assert.equal(out.meals[0].main.meal_name, 'Breakfast');
  assert.equal(out.totals.calories, 2000);
  assert.equal(tidyVariant({ meals: raw.meals.slice(0, 3) }, MENU_A), null);
});

// One meal per call: [calories, protein, carbs, fat] of the main and the alternative.
const numbered = (title, [calories, protein, carbs, fat]) => ({
  meal_name: 'x', meal_title: title,
  nutrition: { calories, protein, carbs, fat },
  ingredients: [{ item: title, 'portionSI(gram)': 100, calories, protein, carbs, fat }],
});
const numberedMenu = (prefix, rows) => ({
  note: '',
  meals: rows.map(([meal, main, alternative]) => ({
    meal, main: numbered(`${prefix} ${meal}`, main), alternative: numbered(`${prefix} other ${meal}`, alternative),
  })),
});

test('replaceOffDishes: a dish whose numbers are wrong becomes the first menu\'s dish, the rest stay', () => {
  // The numbers of a real week from 2026-12-24.
  const base = tidyVariant(numberedMenu('Base', [
    ['Breakfast', [711, 53.1, 71.3, 24.6], [716.2, 43.9, 70.6, 30.9]],
    ['Lunch', [869.9, 67.2, 90.3, 30.4], [884.9, 67.1, 89.7, 30.5]],
    ['Snack', [367, 26.1, 35.9, 14.5], [348.6, 20.2, 36.1, 14.3]],
  ]), { meals: [{ meal: 'Breakfast' }, { meal: 'Lunch' }, { meal: 'Snack' }] });
  const week = tidyVariant(numberedMenu('New', [
    ['Breakfast', [714, 52.8, 73.6, 24.3], [812, 44.2, 71.1, 29.5]], // alternative: 85 kcal nobody can explain
    ['Lunch', [877, 68.2, 91.7, 27.8], [851, 67.9, 89.7, 31.1]],
    ['Snack', [364, 24.8, 53.2, 14.7], [355, 4.8, 32.4, 15.2]], // main: 80 kcal too few; alternative: almost no protein
  ]), base);
  const { variant, swapped } = replaceOffDishes(week, base);
  assert.equal(swapped, 3);
  assert.deepEqual(variant.meals.map((m) => [m.main.meal_title, m.alternative.meal_title]), [
    ['New Breakfast', 'Base other Breakfast'],
    ['New Lunch', 'New other Lunch'],
    ['Base Snack', 'Base other Snack'],
  ]);
  assert.equal(variant.totals.calories, 714 + 877 + 367);
  assert.equal(week.meals[2].main.meal_title, 'New Snack', 'the input is not changed');
});

test('replaceOffDishes: high-fibre food may have more carbs than its calories explain, and small dishes a small gap', () => {
  const base = { meals: [{ meal: 'Lunch', main: numbered('Base', [600, 30, 70, 22]), alternative: null }] };
  const lentils = { meals: [{ meal: 'Lunch', main: numbered('Lentils', [560, 34, 92, 13]), alternative: null }], totals: {} };
  assert.equal(replaceOffDishes(lentils, base).swapped, 0);
  const tea = { meals: [{ meal: 'Snack', main: numbered('Fruit', [60, 1, 18, 0]), alternative: null }], totals: {} };
  const smallBase = { meals: [{ meal: 'Snack', main: numbered('Apple', [80, 0, 20, 0]), alternative: null }] };
  assert.equal(replaceOffDishes(tea, smallBase).swapped, 0);
});

test('replaceOffDishes: a dish far from the meal it replaces is swapped, and never for a base dish that is wrong too', () => {
  const big = { meals: [{ meal: 'Snack', main: numbered('Feast', [700, 40, 90, 20]), alternative: null }], totals: {} };
  const good = { meals: [{ meal: 'Snack', main: numbered('Yogurt', [300, 20, 30, 11]), alternative: null }] };
  assert.equal(replaceOffDishes(big, good).variant.meals[0].main.meal_title, 'Yogurt');
  const wrongBase = { meals: [{ meal: 'Snack', main: numbered('Yogurt', [300, 5, 5, 1]), alternative: null }] };
  const out = replaceOffDishes(big, wrongBase);
  assert.equal(out.swapped, 0);
  assert.equal(out.variant.meals[0].main.meal_title, 'Feast');
});

test('checkVariant accepts a different menu with the right calories', () => {
  assert.deepEqual(checkVariant(tidyVariant(MENU_B, MENU_A), MENU_A, { avoidTitles: dishTitles(MENU_A), dailyCalories: 2000 }), { ok: true });
});

test('checkVariant drops a menu that repeats dishes the client already has', () => {
  const copy = menu([
    ['omelette  with toast', 'Oat porridge'],
    ['Chicken with rice', 'Lentil soup'],
    ['Baked cod with quinoa', 'Chicken salad'],
    ['Banana and walnuts', 'Hummus and carrots'],
  ]);
  const verdict = checkVariant(tidyVariant(copy, MENU_A), MENU_A, { avoidTitles: dishTitles(MENU_A), dailyCalories: 2000 });
  assert.deepEqual(verdict, { ok: false, reason: 'repeated_dishes' });
});

test('checkVariant drops a menu whose calories miss the target by more than 10%', () => {
  const heavy = menu(MENU_B.meals.map((m) => [m.main.meal_title, m.alternative.meal_title]), { calories: [600, 900, 800, 300] });
  const verdict = checkVariant(tidyVariant(heavy, MENU_A), MENU_A, { avoidTitles: dishTitles(MENU_A), dailyCalories: 2000 });
  assert.deepEqual(verdict, { ok: false, reason: 'calories_off' });
  const near = menu(MENU_B.meals.map((m) => [m.main.meal_title, m.alternative.meal_title]), { calories: [400, 700, 700, 350] });
  assert.equal(checkVariant(tidyVariant(near, MENU_A), MENU_A, { avoidTitles: dishTitles(MENU_A), dailyCalories: 2000 }).ok, true);
});

test('checkVariant drops a menu that names a food the client is allergic to', () => {
  const nutty = menu([
    ['Shakshuka', 'Oat porridge'],
    ['Beef stir fry', 'Lentil soup'],
    ['Baked cod with quinoa', 'Chicken salad'],
    ['Banana with peanut butter', 'Hummus and carrots'],
  ]);
  const opts = { avoidTitles: dishTitles(MENU_A), dailyCalories: 2000 };
  assert.equal(checkVariant(tidyVariant(nutty, MENU_A), MENU_A, { ...opts, allergies: ['Peanuts'] }).reason, 'allergy_word');
  assert.deepEqual(checkVariant(tidyVariant(nutty, MENU_A), MENU_A, { ...opts, allergies: 'none' }), { ok: true });
  // an ingredient counts too, not only the title
  const hidden = JSON.parse(JSON.stringify(MENU_B));
  hidden.meals[1].alternative.ingredients.push(ing('sesame oil', 0));
  assert.equal(checkVariant(tidyVariant(hidden, MENU_A), MENU_A, { ...opts, allergies: 'sesame; gluten' }).reason, 'allergy_word');
});


test('the prompt carries the profile, the targets and every dish to avoid', () => {
  const { systemPrompt, userPrompt } = buildWeekVariantPrompt({
    basePlan: MENU_A, avoidLines: ['Breakfast: Omelette with toast'], userProfile: { allergies: ['peanuts'] }, dailyCalories: 2000, macrosTarget: { protein: '120g' },
  });
  assert.match(systemPrompt, /allergic/);
  assert.match(userPrompt, /"allergies":\["peanuts"\]/);
  assert.match(userPrompt, /calories: 2000/);
  assert.match(userPrompt, /- Breakfast: Omelette with toast/);
});

// ── Making the week ───────────────────────────────────────────────────────────

test('three menus: two new plans with weekdays, and the first menu keeps Sun Wed Fri', async () => {
  const { clientDB, adminDB } = world();
  const model = modelReturning(MENU_B, MENU_C);
  const result = await makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true });

  assert.equal(result.menus, 3);
  const plans = clientDB.tables.client_meal_plans;
  assert.equal(plans.length, 3);
  assert.deepEqual(daysOf(clientDB, 'client_meal_plans', 'plan-a'), [0, 3, 5]);
  assert.deepEqual(plans.map((p) => p.active_days).sort((a, b) => a[0] - b[0]), [[0, 3, 5], [1, 4], [2, 6]]);
  assert.ok(plans.every((p) => p.active === true && p.daily_total_calories === 2000 && !p.dietitian_id));
  assert.deepEqual(plans.map((p) => p.meal_plan_name), ["Dana's Meal Plan", "Dana's Meal Plan (menu 2)", "Dana's Meal Plan (menu 3)"]);

  // both databases hold the same plans, same ids, same days
  const chat = adminDB.tables.meal_plans_and_schemas;
  assert.equal(chat.length, 3);
  for (const p of plans) {
    const row = chat.find((r) => r.id === p.id);
    assert.ok(row, `chat row for ${p.id}`);
    assert.equal(row.status, 'active');
    assert.deepEqual(row.active_days, p.active_days);
    assert.equal(p.original_meal_plan_id, p.id);
  }
  assert.deepEqual(chat.find((r) => r.id !== 'plan-a').schema, [{ meal: 'Breakfast' }]);

  // the third menu was told to avoid the second one's dishes too
  assert.equal(model.calls[0].avoidLines.length, 8);
  assert.equal(model.calls[1].avoidLines.length, 16);
  assert.ok(model.calls[1].avoidLines.includes('Breakfast: Shakshuka'));
});

test('one bad menu: two menus, on alternating days', async () => {
  const { clientDB, adminDB } = world();
  const model = modelReturning(MENU_A, MENU_C); // the first answer just repeats the client's own dishes
  const result = await makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true });
  assert.equal(result.menus, 2);
  assert.deepEqual(daysOf(clientDB, 'client_meal_plans', 'plan-a'), [0, 2, 4, 6]);
  assert.deepEqual(clientDB.tables.client_meal_plans.find((p) => p.id !== 'plan-a').active_days, [1, 3, 5]);
});

test('a menu with a missing meal is asked for again, with the reason, and the week is full', async () => {
  const { clientDB, adminDB } = world();
  const short = { ...MENU_B, meals: MENU_B.meals.slice(0, 3) };
  const model = modelReturning(short, MENU_B, MENU_C);
  const result = await makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true });
  assert.equal(result.menus, 3);
  assert.deepEqual(model.calls.map((c) => Boolean(c.retryNote)), [false, true, false]);
  assert.match(model.calls[1].retryNote, /exactly 4 meals, in this order: Breakfast, Lunch, Dinner, Snack/);
  assert.match(buildWeekVariantPrompt(model.calls[1]).userPrompt, /YOUR LAST MENU WAS REJECTED:\nIt did not have the right meals/);
  assert.doesNotMatch(buildWeekVariantPrompt(model.calls[0]).userPrompt, /REJECTED/);
});

test('a retried menu gets the full allergy checks, and a menu is asked for twice at most', async () => {
  const nutty = JSON.parse(JSON.stringify(MENU_B));
  nutty.meals[3].main.meal_title = 'Banana with peanut butter';
  const { clientDB, adminDB } = world({ allergies: ['peanuts'] });
  const model = modelReturning(nutty, nutty, nutty, nutty, MENU_C);
  const result = await makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true, auditMenu: async () => ({ ok: true }) });
  assert.equal(result.menus, 1);
  assert.equal(model.calls.length, 4);
  assert.match(model.calls[1].retryNote, /peanut/);
  assert.equal(clientDB.tables.client_meal_plans.length, 1);
});

test('the model fails both times: the client keeps the one plan for every day', async () => {
  const { clientDB, adminDB } = world();
  const model = modelReturning(new Error('boom'), new Error('boom'));
  const result = await makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true });
  assert.equal(result.menus, 1);
  assert.equal(clientDB.tables.client_meal_plans.length, 1);
  assert.equal(daysOf(clientDB, 'client_meal_plans', 'plan-a'), null);
  assert.equal(adminDB.tables.meal_plans_and_schemas.length, 1);
});

test('an allergy word in a new menu drops that menu', async () => {
  const nutty = JSON.parse(JSON.stringify(MENU_B));
  nutty.meals[3].main.meal_title = 'Banana with peanut butter';
  const { clientDB, adminDB } = world({ allergies: ['peanuts'] });
  const model = modelReturning(nutty, MENU_C);
  const result = await makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true, auditMenu: async () => ({ ok: true }) });
  assert.equal(result.menus, 2);
  assert.equal(JSON.stringify(clientDB.tables.client_meal_plans).includes('peanut butter'), false);
});

test('a hidden allergen (pesto for a nut allergy) drops the menu by the word check', async () => {
  const pesto = JSON.parse(JSON.stringify(MENU_B));
  pesto.meals[1].main.ingredients.push(ing('basil pesto', 0));
  const { clientDB, adminDB } = world({ allergies: ['nuts'] });
  const model = modelReturning(pesto, MENU_C);
  const audited = [];
  const result = await makeWeekMenus('U1', 'plan-a', {
    clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true,
    auditMenu: async (input) => { audited.push(input); return { ok: true }; },
  });
  assert.equal(result.menus, 2);
  assert.equal(audited.length, 1, 'the word check drops the pesto menu before the AI check');
  assert.deepEqual(audited[0].allergies, ['nuts']);
  // the prompt names the foods to avoid
  assert.match(JSON.stringify(model.calls[0].userProfile.allergy_foods_to_avoid), /pesto/);
});

test('the second AI check can drop a menu, and a failed check drops it too', async () => {
  const { clientDB, adminDB } = world({ allergies: ['kiwi'] });
  const model = modelReturning(MENU_B, MENU_C);
  const verdicts = [{ ok: false, reason: 'allergy_check_flagged', problems: [{ dish: 'x', ingredient: 'y', reason: 'z' }] }, { ok: false, reason: 'allergy_check_failed' }];
  const result = await makeWeekMenus('U1', 'plan-a', {
    clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true,
    auditMenu: async () => verdicts.shift(),
  });
  assert.deepEqual(result, { menus: 1, planIds: ['plan-a'] });
  assert.equal(clientDB.tables.client_meal_plans.length, 1);
});

test('no allergies and no diet rules: the AI check is not called', async () => {
  const { clientDB, adminDB } = world();
  const model = modelReturning(MENU_B, MENU_C);
  let audits = 0;
  const result = await makeWeekMenus('U1', 'plan-a', {
    clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true,
    auditMenu: async () => { audits += 1; return { ok: true }; },
  });
  assert.equal(result.menus, 3);
  assert.equal(audits, 0);
});

test('allergies and diet rules from the clients table count too', async () => {
  const { clientDB, adminDB } = world();
  clientDB.tables.clients = [{ user_code: 'U1', food_allergies: 'sesame', food_limitations: ['vegetarian'] }];
  const sesame = JSON.parse(JSON.stringify(MENU_B)); // has "Hummus and carrots"
  const model = modelReturning(sesame, MENU_A);
  const audited = [];
  await makeWeekMenus('U1', 'plan-a', {
    clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true,
    auditMenu: async (input) => { audited.push(input); return { ok: true }; },
  });
  assert.deepEqual(model.calls[0].userProfile.allergies, ['sesame']);
  assert.deepEqual(model.calls[0].userProfile.limitations, ['vegetarian']);
  assert.equal(audited.length <= 1, true, 'the hummus menu never reaches the AI check');
});

test('no week for: a dietitian plan, a plan that already has days, several plans, an edited plan, a dietitian client', async () => {
  const cases = [
    [{ plans: [basePlanRow({ dietitian_id: 'd1' })] }, 'dietitian_plan'],
    [{ plans: [basePlanRow({ active_days: [0, 1] })] }, 'already_has_days'],
    [{ plans: [basePlanRow(), basePlanRow({ id: 'plan-x', original_meal_plan_id: 'plan-x' })] }, 'several_plans'],
    [{ plans: [basePlanRow({ client_edited_meal_plan: MENU_B })] }, 'client_edited'],
    [{ plans: [basePlanRow({ id: 'plan-new', original_meal_plan_id: 'plan-new' })] }, 'plan_changed'],
    [{ plans: [] }, 'no_plan'],
    [{ chatPlans: [chatPlanRow({ status: 'expired' })] }, 'chat_row_missing'],
  ];
  for (const [setup, reason] of cases) {
    const { clientDB, adminDB } = world(setup);
    const model = modelReturning(MENU_B, MENU_C);
    const result = await makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true });
    assert.equal(result.skipped, reason);
    assert.equal(model.calls.length, 0, `${reason}: the model is not called`);
  }

  const { clientDB, adminDB } = world();
  const model = modelReturning(MENU_B, MENU_C);
  const result = await makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => false });
  assert.equal(result.skipped, 'dietitian_client');
  assert.equal(model.calls.length, 0);
});

test('the plan was replaced while the model worked: nothing is saved', async () => {
  const { clientDB, adminDB } = world();
  let asked = 0;
  const requestVariant = async () => {
    asked += 1;
    if (asked === 1) {
      // "change my plan" finished in the meantime
      clientDB.tables.client_meal_plans[0].active = false;
      clientDB.tables.client_meal_plans.push(basePlanRow({ id: 'plan-new', original_meal_plan_id: 'plan-new' }));
    }
    return asked === 1 ? MENU_B : MENU_C;
  };
  const result = await makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant, allowed: async () => true });
  assert.equal(result.skipped, 'plan_changed');
  assert.equal(clientDB.tables.client_meal_plans.length, 2);
  assert.equal(adminDB.tables.meal_plans_and_schemas.length, 1);
});

test('a failed save is undone in both databases', async () => {
  const { clientDB, adminDB } = world({ failInsertInto: 'client' });
  const model = modelReturning(MENU_B, MENU_C);
  await assert.rejects(makeWeekMenus('U1', 'plan-a', { clientDB, adminDB, requestVariant: model.requestVariant, allowed: async () => true }));
  assert.equal(adminDB.tables.meal_plans_and_schemas.length, 1);
  assert.equal(daysOf(adminDB, 'meal_plans_and_schemas', 'plan-a'), null);
  assert.equal(daysOf(clientDB, 'client_meal_plans', 'plan-a'), null);
});

test('a second run for the same client changes nothing', async () => {
  const { clientDB, adminDB } = world();
  const deps = { clientDB, adminDB, allowed: async () => true };
  await makeWeekMenus('U1', 'plan-a', { ...deps, requestVariant: modelReturning(MENU_B, MENU_C).requestVariant });
  const again = await makeWeekMenus('U1', 'plan-a', { ...deps, requestVariant: modelReturning(MENU_B, MENU_C).requestVariant });
  assert.equal(again.skipped, 'several_plans');
  assert.equal(clientDB.tables.client_meal_plans.length, 3);
});

// ── What the app is given ─────────────────────────────────────────────────────

test('week menus step aside when a dietitian plan is active; otherwise the list is untouched', () => {
  const a = { id: 'a', original_meal_plan_id: 'a', dietitian_id: null, active_days: [0, 3, 5] };
  const b = { id: 'b', original_meal_plan_id: 'b', dietitian_id: null, active_days: [1, 4] };
  const single = { id: 's', original_meal_plan_id: 's', dietitian_id: null, active_days: null };
  const dietitian = { id: 'row-9', original_meal_plan_id: 'chat-plan-1', dietitian_id: 'd1', active_days: null };
  const dietitianDays = { id: 'row-8', original_meal_plan_id: 'chat-plan-2', dietitian_id: null, active_days: [0, 1, 2] };

  assert.deepEqual(hideWeekMenusBehindDietitianPlan([b, a]), [b, a]);
  assert.deepEqual(hideWeekMenusBehindDietitianPlan([dietitian, b, a]), [dietitian]);
  assert.deepEqual(hideWeekMenusBehindDietitianPlan([dietitianDays, b, a]), [dietitianDays]);
  // today's behaviour for plans this feature did not make stays as it is
  assert.deepEqual(hideWeekMenusBehindDietitianPlan([dietitian, single]), [dietitian, single]);
  assert.deepEqual(hideWeekMenusBehindDietitianPlan([dietitian, dietitianDays]), [dietitian, dietitianDays]);
  assert.deepEqual(hideWeekMenusBehindDietitianPlan(null), []);
});

// ── Hooked into plan saving ───────────────────────────────────────────────────

const builderOk = async () => ({
  ok: true,
  json: async () => ({ meals: MENU_B.meals, totals: MENU_B.totals, note: '' }),
  text: async () => '',
});

test('"change my plan" retires every old day-menu, then asks for a new week for the new plan', async () => {
  const oldPlans = [
    basePlanRow({ active_days: [0, 3, 5] }),
    basePlanRow({ id: 'plan-b', original_meal_plan_id: 'plan-b', dietitian_meal_plan: MENU_C, active_days: [1, 4] }),
  ];
  const clientDB = fakeDB({ client_meal_plans: oldPlans });
  const adminDB = fakeDB({
    chat_users: [{ user_code: 'U1', daily_target_total_calories: 2000, macros: { protein: 120, carbs: 160, fat: 60 }, user_language: 'english' }],
    meal_plans_and_schemas: [chatPlanRow({ active_days: [0, 3, 5] }), chatPlanRow({ id: 'plan-b', active_days: [1, 4] })],
  });
  const weekCalls = [];
  const notesCalls = [];
  const result = await createAndSaveOnboardingMealPlanForUser(
    null, 'U1',
    {
      clientDB, adminDB, fetchImpl: builderOk,
      applyClientNotes: async (input) => { notesCalls.push(input); return input.mealPlan; },
      scheduleWeekMenus: (...args) => weekCalls.push(args),
    },
    { clientNotes: 'more fish', replaceActive: true, throwOnError: true },
  );

  const active = clientDB.tables.client_meal_plans.filter((p) => p.active);
  assert.equal(active.length, 1);
  assert.equal(active[0].id, result.planId);
  assert.equal(adminDB.tables.meal_plans_and_schemas.filter((p) => p.status === 'active').length, 1);
  assert.equal(weekCalls.length, 1);
  assert.equal(weekCalls[0][0], 'U1');
  assert.equal(weekCalls[0][1], result.planId);
  // the new plan is told about the dishes of every old day-menu, not only the newest
  const told = notesCalls[0].previousMealTitles.join(' | ');
  assert.match(told, /Omelette with toast/);
  assert.match(told, /Avocado toast with egg/);
});

test('a plan made at sign-up asks for a week too, and a skipped build asks for nothing', async () => {
  const adminDB = fakeDB({
    chat_users: [{ user_code: 'U1', daily_target_total_calories: 2000, macros: null, user_language: 'english' }],
    meal_plans_and_schemas: [],
  });
  const clientDB = fakeDB({ client_meal_plans: [] });
  const weekCalls = [];
  const deps = { clientDB, adminDB, fetchImpl: builderOk, scheduleWeekMenus: (...args) => weekCalls.push(args) };
  const result = await createAndSaveOnboardingMealPlanForUser(null, 'U1', deps);
  assert.equal(weekCalls.length, 1);
  assert.equal(weekCalls[0][1], result.planId);

  // a second call finds the active plan and skips: no build, no week
  await createAndSaveOnboardingMealPlanForUser(null, 'U1', deps);
  assert.equal(weekCalls.length, 1);
});

test('a newer plan that arrives mid-build gets its own week once the running build ends', async () => {
  const { clientDB, adminDB } = world();
  const jobs = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  let call = 0;
  const requestVariant = async () => {
    call += 1;
    if (call <= 2) await gate; // the first build waits here
    return call % 2 === 1 ? MENU_B : MENU_C;
  };
  const deps = { clientDB, adminDB, requestVariant, allowed: async () => true, schedule: (fn) => jobs.push(fn) };

  const first = makeWeekMenus('U1', 'plan-a', deps);
  await new Promise((r) => setImmediate(r));

  // "Change my plan" replaces plan-a with plan-b while the first build runs.
  clientDB.tables.client_meal_plans = [basePlanRow({ id: 'plan-b', original_meal_plan_id: 'plan-b' })];
  adminDB.tables.meal_plans_and_schemas = [chatPlanRow({ id: 'plan-b' })];
  const second = await makeWeekMenus('U1', 'plan-b', deps);
  assert.deepEqual(second, { skipped: 'queued' });

  release();
  assert.deepEqual(await first, { skipped: 'plan_changed' });
  assert.equal(call, 1, 'the old week stops asking for menus');
  assert.equal(jobs.length, 1, 'the newer plan was scheduled again');
  jobs.shift()();
  for (let i = 0; i < 20 && !(clientDB.tables.client_meal_plans || []).some((p) => p.id !== 'plan-b'); i += 1) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(clientDB.tables.client_meal_plans.length, 3);
  assert.deepEqual(daysOf(clientDB, 'client_meal_plans', 'plan-b'), [0, 3, 5]);
});
