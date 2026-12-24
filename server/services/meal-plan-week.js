/**
 * A week of menus instead of one menu that repeats every day.
 *
 * The meal-plan builder returns ONE day's menu, and its main dishes are the client's own
 * meals (the saved meal structure), so calling it again gives the same dishes. This service
 * takes that menu (menu 1) and asks the model for up to two more menus with different dishes
 * for the same meals, the same daily calories and the same limits. Each menu is saved as its
 * own active plan with weekdays (active_days, 0 = Sunday). With three menus no two days in a
 * row are the same; with two, only Saturday → Sunday is:
 *
 *   3 menus:  menu 1 Sun Wed Fri · menu 2 Mon Thu · menu 3 Tue Sat
 *   2 menus:  menu 1 Sun Tue Thu Sat · menu 2 Mon Wed Fri
 *
 * It runs after the first menu is saved and never blocks it. When a new menu fails a check
 * (calories, repeated dishes, an allergen) it is asked for once more with the reason, then
 * dropped; with no good menu the client keeps the single plan, as before. Allergies are checked twice (allergen-check.js): a word check
 * that knows which foods usually carry each allergen, then a second AI pass over the
 * finished menu. Both fail closed.
 *
 * A run that is cut off (the server stopped) is made again when the client next opens their
 * plan: see week-menu-mark.js and catchUpWeekMenus.
 *
 * Off unless MEAL_PLAN_WEEK_MENUS is set: "on" for everyone, or a comma list of user codes.
 */

const { randomUUID } = require('crypto');
const { mealPlanSchema } = require('../utils/constants');
const { normalizeMealPlanForDb } = require('../utils/nutritionFormats');
const { clientFoodRules, FOOD_SAFETY_RULE } = require('../utils/clientFoodRules');
const { calculateMainTotalsFromMeals } = require('../utils/helpers');
const { postChatCompletion, chatTarget } = require('./llmProvider');
const { legacyMealPlanTarget } = require('./ai.service');
const weekMark = require('./week-menu-mark');
const {
  allergyItems,
  limitationItems,
  allergenRules,
  findAllergenHits,
  allergenPromptLines,
  auditMenuWithModel,
} = require('./allergen-check');

const WEEK_LAYOUTS = {
  3: [[0, 3, 5], [1, 4], [2, 6]],
  2: [[0, 2, 4, 6], [1, 3, 5]],
};
const MAX_EXTRA_MENUS = 2;
/** Tries per extra menu: a menu that fails a check is asked for once more, with the reason. */
const TRIES_PER_MENU = 2;
/** A new menu may miss the daily calories by this share (or 150 kcal, whichever is more). */
const CALORIE_TOLERANCE = 0.1;
const CALORIE_TOLERANCE_MIN_KCAL = 150;
/** Protein, carbs and fat may explain this much less / more than a dish's calories (fibre explains "more"). */
const MACRO_KCAL_UNDER = 0.08;
const MACRO_KCAL_OVER = 0.15;
/** A dish stands in for the base menu's main dish of that meal: about its calories, at least half its protein. */
const DISH_CALORIE_TOLERANCE = 0.2;
const DISH_CALORIE_TOLERANCE_MIN_KCAL = 100;
const DISH_PROTEIN_SHARE = 0.5;

const inFlight = new Set();
// A newer plan that arrived while a week was being made: user code → plan id. When the
// running build ends (it drops its own result as plan_changed), the week is made again for it.
const queued = new Map();

// ── Switch ────────────────────────────────────────────────────────────────────

/** MEAL_PLAN_WEEK_MENUS: unset/"off" → nobody, "on" → everyone, "A1,B2" → those user codes. */
function weekMenusEnabledFor(userCode, env = process.env) {
  const raw = String(env.MEAL_PLAN_WEEK_MENUS || '').trim().toLowerCase();
  if (!raw || raw === 'off' || raw === 'false' || raw === '0') return false;
  if (raw === 'on' || raw === 'true' || raw === '1' || raw === 'all') return true;
  const code = String(userCode || '').trim().toLowerCase();
  return Boolean(code) && raw.split(',').map((s) => s.trim()).filter(Boolean).includes(code);
}

// ── Pure helpers ──────────────────────────────────────────────────────────────

const tidyTitle = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Every dish title in a plan (main and alternative), tidied for comparing. */
function dishTitles(plan) {
  const meals = Array.isArray(plan?.meals) ? plan.meals : [];
  const out = [];
  for (const m of meals) {
    for (const part of [m?.main, m?.alternative]) {
      const title = tidyTitle(part?.meal_title);
      if (title) out.push(title);
    }
  }
  return out;
}

/** "Breakfast: Omelette with toast" lines for the prompt. */
function dishLines(plan) {
  const meals = Array.isArray(plan?.meals) ? plan.meals : [];
  const out = [];
  for (const m of meals) {
    const name = String(m?.meal || '').trim();
    for (const part of [m?.main, m?.alternative]) {
      const title = String(part?.meal_title || '').trim();
      if (title) out.push(name ? `${name}: ${title}` : title);
    }
  }
  return out;
}

const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

/** A dish's numbers are the sum of its ingredients, so the card and the list always agree. */
function nutritionFromIngredients(part) {
  const ings = Array.isArray(part?.ingredients) ? part.ingredients : [];
  const sum = ings.reduce(
    (acc, ing) => ({
      calories: acc.calories + (Number(ing?.calories) || 0),
      protein: acc.protein + (Number(ing?.protein) || 0),
      carbs: acc.carbs + (Number(ing?.carbs) || 0),
      fat: acc.fat + (Number(ing?.fat) || 0),
    }),
    { calories: 0, protein: 0, carbs: 0, fat: 0 },
  );
  if (!(sum.calories > 0)) return null;
  return { calories: Math.round(sum.calories), protein: round1(sum.protein), carbs: round1(sum.carbs), fat: round1(sum.fat) };
}

/**
 * The model's menu in the stored shape: the base menu's meal names (by position), each dish's
 * numbers summed from its ingredients, and totals summed from the main dishes.
 * Returns null when the menu does not have the same number of meals as the base.
 */
function tidyVariant(raw, basePlan) {
  const baseMeals = Array.isArray(basePlan?.meals) ? basePlan.meals : [];
  const rawMeals = Array.isArray(raw?.meals) ? raw.meals : [];
  if (!baseMeals.length || rawMeals.length !== baseMeals.length) return null;

  const meals = rawMeals.map((meal, i) => {
    const mealName = baseMeals[i].meal;
    const fix = (part) => {
      if (!part || typeof part !== 'object') return part;
      const nutrition = nutritionFromIngredients(part) || part.nutrition;
      return { ...part, meal_name: mealName, nutrition };
    };
    return { ...meal, meal: mealName, main: fix(meal?.main), alternative: fix(meal?.alternative) };
  });

  // normalizeMealPlanForDb re-sorts meals by name; the names are the base's, so the order is too.
  const normalized = normalizeMealPlanForDb({ note: typeof raw?.note === 'string' ? raw.note : '', meals });
  const totals = calculateMainTotalsFromMeals(normalized.meals);
  return {
    ...normalized,
    totals: {
      calories: Math.round(totals.calories),
      protein: round1(totals.protein),
      carbs: round1(totals.carbs),
      fat: round1(totals.fat),
    },
  };
}

/** Do a dish's calories fit its own protein, carbs and fat? */
function numbersAddUp(dish) {
  const n = dish?.nutrition || {};
  const calories = Number(n.calories) || 0;
  if (!(calories > 0)) return false;
  const fromMacros = 4 * (Number(n.protein) || 0) + 4 * (Number(n.carbs) || 0) + 9 * (Number(n.fat) || 0);
  const gap = fromMacros - calories;
  if (Math.abs(gap) <= 25) return true;
  return gap < 0 ? -gap <= calories * MACRO_KCAL_UNDER : gap <= calories * MACRO_KCAL_OVER;
}

/** Can this dish stand in for the base menu's main dish of the same meal? */
function dishFits(dish, baseMain) {
  if (!numbersAddUp(dish)) return false;
  const want = Number(baseMain?.nutrition?.calories) || 0;
  if (want > 0) {
    const allowed = Math.max(DISH_CALORIE_TOLERANCE_MIN_KCAL, want * DISH_CALORIE_TOLERANCE);
    if (Math.abs((Number(dish.nutrition.calories) || 0) - want) > allowed) return false;
  }
  const protein = Number(baseMain?.nutrition?.protein) || 0;
  return protein < 15 || (Number(dish.nutrition.protein) || 0) >= protein * DISH_PROTEIN_SHARE;
}

/**
 * The model writes its own numbers, and now and then a dish's calories do not match its
 * ingredients or it is far from the meal it replaces. Such a dish is swapped for the same meal's
 * dish in the base menu, which the client already has. Nothing is swapped when the base dish has
 * the same problem. → { variant, swapped: number of dishes }
 */
function replaceOffDishes(variant, basePlan) {
  const baseMeals = Array.isArray(basePlan?.meals) ? basePlan.meals : [];
  let swapped = 0;
  const meals = variant.meals.map((meal, i) => {
    const base = baseMeals[i];
    const pick = (part) => {
      const dish = meal?.[part];
      if (!dish || typeof dish !== 'object' || dishFits(dish, base?.main)) return dish;
      if (!base?.[part] || !dishFits(base[part], base.main)) return dish;
      swapped += 1;
      return { ...base[part], meal_name: dish.meal_name ?? base[part].meal_name };
    };
    return { ...meal, main: pick('main'), alternative: pick('alternative') };
  });
  if (!swapped) return { variant, swapped };
  const totals = calculateMainTotalsFromMeals(meals);
  return {
    swapped,
    variant: {
      ...variant,
      meals,
      totals: {
        calories: Math.round(totals.calories),
        protein: round1(totals.protein),
        carbs: round1(totals.carbs),
        fat: round1(totals.fat),
      },
    },
  };
}

/**
 * Is this new menu good enough to give a client? → { ok: true } or { ok: false, reason }.
 *   avoidTitles  dishes the client already has on other days (tidied titles)
 *   allergies    the client's food_allergies as stored
 *   dailyCalories the daily target; falls back to the base menu's own total
 */
function checkVariant(variant, basePlan, { avoidTitles = [], allergies = null, dailyCalories = null } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const meals = Array.isArray(variant?.meals) ? variant.meals : [];
  const baseMeals = Array.isArray(basePlan?.meals) ? basePlan.meals : [];
  if (!meals.length || meals.length !== baseMeals.length) return fail('meal_count');

  for (const m of meals) {
    const main = m?.main;
    if (!tidyTitle(main?.meal_title)) return fail('missing_main');
    if (!Array.isArray(main?.ingredients) || main.ingredients.length === 0) return fail('missing_ingredients');
    if (!(Number(main?.nutrition?.calories) > 0)) return fail('missing_calories');
  }

  const avoid = new Set(avoidTitles.map(tidyTitle));
  const mains = meals.map((m) => tidyTitle(m.main.meal_title));
  const repeats = mains.filter((t) => avoid.has(t)).length;
  if (repeats > Math.floor(meals.length / 4)) return fail('repeated_dishes');
  if (new Set(mains).size < mains.length) return fail('same_dish_twice');

  const target = Number(dailyCalories) > 0 ? Number(dailyCalories) : Number(basePlan?.totals?.calories) || 0;
  if (target > 0) {
    const allowed = Math.max(CALORIE_TOLERANCE_MIN_KCAL, target * CALORIE_TOLERANCE);
    if (Math.abs((Number(variant?.totals?.calories) || 0) - target) > allowed) return fail('calories_off');
  }

  const hits = findAllergenHits(variant, allergenRules(allergies));
  if (hits.length) return { ...fail('allergy_word'), hits };

  return { ok: true };
}

/** Which weekdays each menu gets, menu 1 first. One menu → null (every day, as before). */
function weekLayout(menuCount) {
  return WEEK_LAYOUTS[menuCount] || null;
}

/** What to tell the model when its last menu failed a check. '' when there is nothing useful to say. */
function retryAdvice(verdict, basePlan) {
  const names = (basePlan?.meals || []).map((m) => String(m?.meal || '').trim());
  switch (verdict?.reason) {
    case 'meal_count':
      return `It did not have the right meals. Return exactly ${names.length} meals, in this order: ${names.join(', ')}.`;
    case 'missing_main':
    case 'missing_ingredients':
    case 'missing_calories':
      return 'A meal had no main dish, no ingredients or no calories. Fill in every meal completely.';
    case 'repeated_dishes':
    case 'same_dish_twice':
      return 'It repeated dishes. Every dish must be new, and no dish may appear twice.';
    case 'calories_off':
      return 'Its daily calories missed the target. Adjust the portions in grams so the main dishes add up to the daily calories.';
    case 'allergy_word':
    case 'allergy_check_flagged': {
      const found = (verdict.hits || []).map((h) => `${h.food} (${h.allergy})`).concat((verdict.problems || []).map((p) => (typeof p === 'string' ? p : JSON.stringify(p))));
      return `It broke the client's allergies or diet rules${found.length ? `: ${found.slice(0, 10).join('; ')}` : ''}. Use different dishes without these foods.`;
    }
    default:
      return '';
  }
}

// ── The model call ────────────────────────────────────────────────────────────

function buildWeekVariantPrompt({ basePlan, avoidLines = [], userProfile = {}, dailyCalories = null, macrosTarget = null, retryNote = '' }) {
  const systemPrompt = `
You are an expert clinical dietitian and precise data processor. A client has a daily meal plan and would be bored eating it every day. You receive that plan (the BASE MENU) and write ONE more day's menu for the same client, for a different day of the week. Return it in the required schema.

RULES & GUARDRAILS:
1. USER PROFILE ADHERENCE: Strictly enforce all allergies, dietary restrictions, medical conditions, limitations and food_rules in the USER PROFILE. Never include a food the client is allergic to, in any form.
2. DIFFERENT DISHES: Every main dish and every alternative must be a different dish from all dishes in the DISHES ALREADY IN THE WEEK list, and no dish may appear twice in your menu. Change the dish itself (the main food and how it is prepared), not only a side or a seasoning.
3. SAME KIND OF CLIENT: Keep to the style of the BASE MENU: the same diet type (for example vegetarian, kosher-style, no pork), the same kind of everyday foods and cuisine, and the same effort to prepare. A light breakfast stays a light breakfast; a cooked lunch stays a cooked lunch.
4. STRUCTURE: Keep the same meals, in the same order, with the same "meal" names as the BASE MENU. Each meal has a main option and an alternative, and both stay close to that meal's calories and protein in the BASE MENU.
5. DAILY TOTAL INTEGRITY: Keep the daily totals (sum of the main options) within ±100 kcal of the daily calorie target and within ±10% of each daily macro target.
6. LANGUAGE: Write the note, meal titles, meal names and ingredient names in the same language as the BASE MENU.
7. DATA ACCURACY: Give realistic macros, calories and household measures for each ingredient's portion in grams. A dish's nutrition is the sum of its ingredients. Set UPC to null and "brand of pruduct" to "". Calculate each meal's nutrition and the plan totals.
8. ${FOOD_SAFETY_RULE}
`;

  const userPrompt = `
USER PROFILE:
${JSON.stringify(userProfile)}

DAILY TARGETS:
calories: ${dailyCalories ?? 'keep the BASE MENU totals'}
macros: ${macrosTarget ? JSON.stringify(macrosTarget) : 'keep the BASE MENU totals'}

DISHES ALREADY IN THE WEEK (do not repeat any of them):
${avoidLines.length ? avoidLines.map((t) => `- ${t}`).join('\n') : '(none)'}

BASE MENU:
${JSON.stringify(basePlan)}
${retryNote ? `\nYOUR LAST MENU WAS REJECTED:\n${retryNote}\n` : ''}
INSTRUCTIONS:
Write one new day's menu for this client: the same meals and targets as the BASE MENU, with different dishes. Return the full plan.
`;

  return { systemPrompt, userPrompt };
}

/** One new menu from the model (same deployment as "change my plan"). Throws on any failure. */
async function requestVariantMenu(promptInput, { fetchImpl = fetch, env = process.env } = {}) {
  const legacy = legacyMealPlanTarget(env);
  if (!chatTarget({ role: 'mealPlan', legacy, env })) throw new Error('The meal-plan model is not configured on the server');

  const { systemPrompt, userPrompt } = buildWeekVariantPrompt(promptInput);
  const response = await postChatCompletion({
    role: 'mealPlan',
    kind: 'text',
    legacy,
    env,
    fetchImpl,
    body: {
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
      response_format: { type: 'json_schema', json_schema: { name: 'week_menu', strict: true, schema: mealPlanSchema } },
      temperature: 0.7,
      max_tokens: 8000,
    },
  });

  if (!response || !response.ok) {
    const errText = response ? await response.text().catch(() => '') : '';
    throw new Error(`Week-menu pass failed (${response ? response.status : 'no response'}): ${errText.slice(0, 300)}`);
  }
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('Week-menu pass returned empty content');
  let parsed;
  try { parsed = JSON.parse(content); } catch (e) { throw new Error(`Failed to parse week-menu JSON: ${e.message}`); }
  if (!Array.isArray(parsed?.meals) || parsed.meals.length === 0) throw new Error('Week-menu pass returned no meals');
  return parsed;
}

// ── Reading and saving ────────────────────────────────────────────────────────

const hasDays = (row) => Array.isArray(row?.active_days) && row.active_days.length > 0;

/**
 * The client's one plan, when a week can be made from it. → { base } or { skipped: reason }.
 * A week is made only from a single active AI-made plan that still covers every day.
 */
async function loadBasePlan(userCode, basePlanId, { clientDB }) {
  const { data, error } = await clientDB
    .from('client_meal_plans')
    .select('id, user_code, dietitian_id, original_meal_plan_id, meal_plan_name, dietitian_meal_plan, client_edited_meal_plan, daily_total_calories, macros_target, active_days')
    .eq('user_code', userCode)
    .eq('active', true);
  if (error) throw error;
  const plans = data || [];
  if (plans.length !== 1) return { skipped: plans.length ? 'several_plans' : 'no_plan' };
  const base = plans[0];
  if (basePlanId && base.id !== basePlanId) return { skipped: 'plan_changed' };
  if (base.dietitian_id) return { skipped: 'dietitian_plan' };
  if (hasDays(base)) return { skipped: 'already_has_days' };
  if (base.client_edited_meal_plan) return { skipped: 'client_edited' };
  const menu = base.dietitian_meal_plan;
  if (!Array.isArray(menu?.meals) || menu.meals.length === 0) return { skipped: 'empty_plan' };
  // The client brought this plan themselves ("Import my meal plan"); it is not ours to vary.
  if (menu.source === 'client_import') return { skipped: 'imported_plan' };
  return { base };
}

async function must(query) {
  const { error } = await query;
  if (error) throw error;
}

/** Takes a half-saved week back out: exactly the plans one run made, then the first menu is every day again. */
async function removeWeek(userCode, basePlanId, menuIds, { clientDB, adminDB }) {
  for (const id of menuIds) {
    await must(clientDB.from('client_meal_plans').delete().eq('id', id).eq('user_code', userCode));
    await must(adminDB.from('meal_plans_and_schemas').delete().eq('id', id).eq('user_code', userCode));
  }
  await must(clientDB.from('client_meal_plans').update({ active_days: null }).eq('id', basePlanId));
  await must(adminDB.from('meal_plans_and_schemas').update({ active_days: null }).eq('id', basePlanId));
}

/** A server stopped between two inserts: clear what it left, so the week can be made again. */
async function clearHalfSavedWeek(userCode, basePlanId, { clientDB, adminDB, nowMs }) {
  if (!basePlanId) return;
  const mark = weekMark.readMark(await weekMark.readRow(adminDB, basePlanId));
  if (!mark?.menu_ids?.length || weekMark.isClosed(mark) || weekMark.isHeld(mark, nowMs)) return;
  const held = await weekMark.claim(adminDB, basePlanId, nowMs, { cleanup: true });
  if (held.skipped) return;
  const { data: client, error } = await clientDB
    .from('client_meal_plans').select('id, active, active_days').eq('id', basePlanId).eq('user_code', userCode).maybeSingle();
  if (error && error.code !== 'PGRST116') throw error;
  // The first menu's weekdays are saved last, so when they are there the whole week is.
  if (client && hasDays(client)) {
    await weekMark.release(adminDB, basePlanId, held.token, 'done');
    return;
  }
  // "Change my plan" retired this plan in the meantime; its extra menus were retired with it.
  if (client?.active) await removeWeek(userCode, basePlanId, mark.menu_ids, { clientDB, adminDB });
  await weekMark.release(adminDB, basePlanId, held.token, 'waiting');
}

/**
 * Makes the extra menus for one client and saves the week. Resolves to
 * { menus, planIds } (menus = how many the client now has) or { skipped: reason }.
 * deps: clientDB, adminDB, and for tests requestVariant, allowed, now.
 */
async function makeWeekMenus(userCode, basePlanId, deps = {}) {
  const { clientDB, adminDB } = deps;
  const requestVariant = deps.requestVariant || ((input) => requestVariantMenu(input, deps));
  if (!userCode || !clientDB || !adminDB) return { skipped: 'not_configured' };
  if (inFlight.has(userCode)) {
    queued.set(userCode, basePlanId);
    return { skipped: 'queued' };
  }
  inFlight.add(userCode);
  const nowMs = () => (deps.now ? deps.now() : new Date()).getTime();
  let held = null; // { planId, token } while this run owns the plan's note
  let outcome = 'waiting';

  try {
    await clearHalfSavedWeek(userCode, basePlanId, { clientDB, adminDB, nowMs: nowMs() });
    const first = await loadBasePlan(userCode, basePlanId, { clientDB });
    if (first.skipped) return first;
    const base = first.base;
    const baseMenu = base.dietitian_meal_plan;

    // Clients with a real dietitian keep one plan until the dietitian decides; same rule as "change my plan".
    const allowed = deps.allowed || (async () => (await require('./meal-plan-regeneration').checkRegenerationAllowed(userCode, { clientDB, adminDB })).allowed);
    if (!(await allowed())) return { skipped: 'dietitian_client' };

    const { data: chatRow, error: chatRowError } = await adminDB
      .from('meal_plans_and_schemas')
      .select('id, schema, status')
      .eq('id', base.id)
      .maybeSingle();
    if (chatRowError && chatRowError.code !== 'PGRST116') throw chatRowError;
    if (!chatRow || chatRow.status !== 'active') return { skipped: 'chat_row_missing' };

    // One run at a time across all servers.
    const taken = await weekMark.claim(adminDB, base.id, nowMs());
    if (taken.skipped) return taken;
    held = { planId: base.id, token: taken.token };

    const { data: profileRow, error: profileError } = await adminDB
      .from('chat_users')
      .select('food_allergies, food_limitations, medical_conditions, nursing_status, client_preference, recommendations, user_language, language, created_at')
      .eq('user_code', userCode)
      .maybeSingle();
    if (profileError && profileError.code !== 'PGRST116') throw profileError;

    // Allergies and diet rules can sit in either database; use both.
    const { data: clientRow } = await clientDB
      .from('clients')
      .select('food_allergies, food_limitations, dietary_preferences')
      .eq('user_code', userCode)
      .maybeSingle();
    const allergies = allergyItems(profileRow?.food_allergies, clientRow?.food_allergies);
    const limitations = limitationItems(profileRow?.food_limitations, clientRow?.food_limitations, clientRow?.dietary_preferences);
    const rules = allergenRules(allergies);
    const auditMenu = deps.auditMenu || ((input) => auditMenuWithModel(input, { ...deps, legacy: legacyMealPlanTarget(deps.env || process.env) }));

    const userProfile = {
      allergies,
      allergy_foods_to_avoid: allergenPromptLines(rules),
      limitations: limitations.length ? limitations : null,
      medical_conditions: profileRow?.medical_conditions || null,
      nursing_status: profileRow?.nursing_status || null,
      food_rules: clientFoodRules(profileRow?.client_preference, profileRow?.created_at),
      recommendations: profileRow?.recommendations || null,
      language: profileRow?.user_language || profileRow?.language || 'english',
    };
    const dailyCalories = Number(base.daily_total_calories) || null;
    const macrosTarget = base.macros_target || null;

    // One at a time, so the third menu also avoids the second one's dishes.
    const variants = [];
    const avoidLines = dishLines(baseMenu);
    const avoidTitles = dishTitles(baseMenu);
    const tryOnce = async (retryNote) => {
      const raw = await requestVariant({ basePlan: baseMenu, avoidLines: [...avoidLines], userProfile, dailyCalories, macrosTarget, retryNote });
      const tidied = tidyVariant(raw, baseMenu);
      if (!tidied) return { ok: false, reason: 'meal_count' };
      const { variant, swapped } = replaceOffDishes(tidied, baseMenu);
      if (swapped) console.log(`Week menu for user_code ${userCode}: ${swapped} dish(es) with wrong numbers replaced by the first menu's dish`);
      const verdict = checkVariant(variant, baseMenu, { avoidTitles, allergies, dailyCalories });
      if (!verdict.ok) return verdict;
      if (allergies.length || limitations.length) {
        const audit = await auditMenu({ plan: variant, allergies, limitations });
        if (!audit?.ok) return { ok: false, reason: audit?.reason || 'allergy_check_failed', problems: audit?.problems };
      }
      return { ok: true, variant };
    };
    for (let i = 0; i < MAX_EXTRA_MENUS; i += 1) {
      let retryNote = '';
      for (let attempt = 1; attempt <= TRIES_PER_MENU; attempt += 1) {
        // A newer plan arrived: this week would be thrown away, so stop asking for menus.
        if (queued.has(userCode)) break;
        let result;
        try {
          result = await tryOnce(retryNote);
        } catch (e) {
          result = { ok: false, reason: `failed: ${e?.message || e}` };
        }
        if (result.ok) {
          variants.push(result.variant);
          avoidLines.push(...dishLines(result.variant));
          avoidTitles.push(...dishTitles(result.variant));
          break;
        }
        const last = attempt === TRIES_PER_MENU;
        console.warn(`⚠️ Week menu ${i + 2} ${last ? 'dropped' : 'will be tried again'} for user_code ${userCode}: ${result.reason}`);
        retryNote = retryAdvice(result, baseMenu);
      }
    }
    if (!variants.length) return { menus: 1, planIds: [base.id] };

    // The model took a while. Make sure the client still has that same single plan.
    const again = await loadBasePlan(userCode, base.id, { clientDB });
    if (again.skipped) return again;

    const layout = weekLayout(1 + variants.length);
    const now = (deps.now ? deps.now() : new Date()).toISOString();
    const baseName = base.meal_plan_name || 'Meal Plan';
    const menuIds = variants.map(() => randomUUID());

    // Written before the first insert, and only if this run still owns the plan.
    if (!(await weekMark.updateHeld(adminDB, base.id, held.token, { menu_ids: menuIds }))) {
      return { skipped: 'running_elsewhere' };
    }

    try {
      for (let i = 0; i < variants.length; i += 1) {
        const id = menuIds[i];
        const name = `${baseName} (menu ${i + 2})`;
        const days = layout[i + 1];
        await must(adminDB.from('meal_plans_and_schemas').insert({
          id, record_type: 'meal_plan', user_code: userCode, meal_plan_name: name,
          schema: chatRow.schema ?? null, meal_plan: variants[i], status: 'active',
          daily_total_calories: base.daily_total_calories, macros_target: base.macros_target,
          active_from: now, active_days: days, created_at: now, updated_at: now,
        }));
        await must(clientDB.from('client_meal_plans').insert({
          id, user_code: userCode, original_meal_plan_id: id, meal_plan_name: name,
          dietitian_meal_plan: variants[i], active: true,
          daily_total_calories: base.daily_total_calories, macros_target: base.macros_target,
          active_days: days, created_at: now, updated_at: now,
        }));
      }
      // The client's copy last: once it has weekdays, the week is complete.
      await must(adminDB.from('meal_plans_and_schemas').update({ active_days: layout[0], updated_at: now }).eq('id', base.id));
      await must(clientDB.from('client_meal_plans').update({ active_days: layout[0], updated_at: now }).eq('id', base.id));
    } catch (e) {
      await removeWeek(userCode, base.id, menuIds, { clientDB, adminDB }).catch((undoError) => console.error('❌ Week menus: undo failed for user_code', userCode, undoError?.message || undoError));
      throw e;
    }

    outcome = 'done';
    console.log(`✅ Week menus saved for user_code ${userCode}: ${1 + variants.length} menus`);
    return { menus: 1 + variants.length, planIds: [base.id, ...menuIds] };
  } finally {
    if (held) {
      await weekMark.release(adminDB, held.planId, held.token, outcome)
        .catch((e) => console.error('❌ Week menus: note not closed for user_code', userCode, e?.message || e));
    }
    inFlight.delete(userCode);
    if (queued.has(userCode)) {
      const nextPlanId = queued.get(userCode);
      queued.delete(userCode);
      const schedule = deps.schedule || setImmediate;
      schedule(() => {
        makeWeekMenus(userCode, nextPlanId, deps)
          .then((result) => {
            if (result?.skipped) console.log(`ℹ️ Week menus skipped for user_code ${userCode}: ${result.skipped}`);
          })
          .catch((e) => console.error('❌ Week menus failed for user_code', userCode, e?.message || e));
      });
    }
  }
}

/**
 * Starts makeWeekMenus in the background when the switch allows this client.
 * Never throws and never delays the caller. → true when a run was started.
 */
function scheduleWeekMenus(userCode, basePlanId, deps = {}) {
  const env = deps.env || process.env;
  if (!weekMenusEnabledFor(userCode, env)) return false;
  const schedule = deps.schedule || setImmediate;
  schedule(() => {
    makeWeekMenus(userCode, basePlanId, deps)
      .then((result) => {
        if (result?.skipped) console.log(`ℹ️ Week menus skipped for user_code ${userCode}: ${result.skipped}`);
      })
      .catch((e) => console.error('❌ Week menus failed for user_code', userCode, e?.message || e));
  });
  return true;
}

/**
 * What to store in change_log when a new AI plan is saved: the note that a week is owed, or
 * nothing when the switch does not allow this client.
 */
function weekMenusOwed(userCode, at, env = process.env) {
  return weekMenusEnabledFor(userCode, env) ? { change_log: [weekMark.newMark(at)] } : {};
}

const LOOK_AGAIN_MS = 2 * 60 * 1000;
const lastLook = new Map();

/**
 * Called when the client opens their plan, with the active plans just read. When a week was
 * promised and its build was cut off, it is made again in the background. Never throws and
 * never delays the caller. → a promise of what happened when it looked, else null.
 */
function catchUpWeekMenus(userCode, plans, deps = {}) {
  if (!weekMenusEnabledFor(userCode, deps.env || process.env)) return null;
  if (!deps.clientDB || !deps.adminDB || inFlight.has(userCode)) return null;
  const rows = Array.isArray(plans) ? plans : [];
  const isAiRow = (p) => !p?.dietitian_id && p?.original_meal_plan_id != null && p.original_meal_plan_id === p.id;
  if (!rows.length || !rows.every(isAiRow)) return null;
  // The first menu has no weekdays until the whole week is saved.
  const waiting = rows.filter((p) => !hasDays(p) && !p.client_edited_meal_plan);
  if (waiting.length !== 1) return null;

  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  if (nowMs - (lastLook.get(userCode) || 0) < LOOK_AGAIN_MS) return null;
  if (lastLook.size > 5000) lastLook.clear();
  lastLook.set(userCode, nowMs);

  const planId = waiting[0].id;
  return (async () => {
    const mark = weekMark.readMark(await weekMark.readRow(deps.adminDB, planId));
    if (!weekMark.isOwed(mark, nowMs)) return { skipped: 'not_owed' };
    console.log(`ℹ️ Week menus made again for user_code ${userCode}: the last build was cut off`);
    return makeWeekMenus(userCode, planId, deps);
  })().catch((e) => {
    console.error('❌ Week menus catch-up failed for user_code', userCode, e?.message || e);
    return { skipped: 'failed' };
  });
}

/**
 * What the app should get from the client's active plans. When a dietitian's plan is active
 * next to AI week menus, the week menus step aside (they carry weekdays, so they would
 * otherwise win over a dietitian's every-day plan). Anything else is returned as it is.
 */
function hideWeekMenusBehindDietitianPlan(plans) {
  const rows = Array.isArray(plans) ? plans : [];
  const isAiRow = (p) => !p?.dietitian_id && p?.original_meal_plan_id != null && p.original_meal_plan_id === p.id;
  const isWeekMenu = (p) => isAiRow(p) && hasDays(p);
  if (!rows.some(isWeekMenu) || !rows.some((p) => !isAiRow(p))) return rows;
  return rows.filter((p) => !isWeekMenu(p));
}

module.exports = {
  WEEK_LAYOUTS,
  weekMenusEnabledFor,
  dishTitles,
  dishLines,
  tidyVariant,
  replaceOffDishes,
  checkVariant,
  retryAdvice,
  weekLayout,
  buildWeekVariantPrompt,
  requestVariantMenu,
  makeWeekMenus,
  scheduleWeekMenus,
  weekMenusOwed,
  catchUpWeekMenus,
  hideWeekMenusBehindDietitianPlan,
};
