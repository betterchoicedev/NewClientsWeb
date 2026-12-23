// Run: node --test tests/allergenCheck.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  allergyItems,
  allergenRules,
  findAllergenHits,
  auditMenuWithModel,
  buildAuditPrompt,
} = require('../services/allergen-check');

/** A one-meal menu whose main dish has these ingredient names. */
const menuWith = (title, items) => ({
  meals: [{ meal: 'Lunch', main: { meal_title: title, main_protein_source: '', ingredients: items.map((item) => ({ item })) } }],
});
const hitsFor = (allergies, title, items = []) => findAllergenHits(menuWith(title, items), allergenRules(allergies));
const flagged = (...args) => hitsFor(...args).length > 0;

test('allergyItems: list or text, both databases, "none" dropped', () => {
  assert.deepEqual(allergyItems(['Peanuts', 'none'], 'Milk; אגוזים'), ['peanuts', 'milk', 'אגוזים']);
  assert.deepEqual(allergyItems(null, 'אין', ''), []);
});

test('hidden sources are caught', () => {
  assert.ok(flagged(['nuts'], 'Pasta with pesto'));
  assert.ok(flagged(['tree nuts'], 'Yogurt', ['granola', 'marzipan bites']));
  assert.ok(flagged(['sesame'], 'Falafel plate', ['hummus']));
  assert.ok(flagged(['sesame'], 'Chicken', ["za'atar"]));
  assert.ok(flagged(['gluten'], 'Chicken schnitzel'));
  assert.ok(flagged(['celiac'], 'Stir fry', ['soy sauce']));
  assert.ok(flagged(['milk'], 'Omelette', ['feta']));
  assert.ok(flagged(['lactose'], 'Pasta', ['parmesan']));
  assert.ok(flagged(['eggs'], 'Tuna sandwich', ['mayonnaise']));
  assert.ok(flagged(['fish'], 'Caesar salad'));
  assert.ok(flagged(['shellfish'], 'Paella', ['shrimp']));
  assert.ok(flagged(['soy'], 'Poke bowl', ['edamame']));
  assert.ok(flagged(['peanuts'], 'Snack', ['bamba']));
});

test('Hebrew allergies and Hebrew menus, with a one-letter prefix', () => {
  assert.ok(flagged(['אגוזים'], 'סלט', ['שקדים קלויים']));
  assert.ok(flagged(['שומשום'], 'עוף', ['וטחינה']));
  assert.ok(flagged(['גלוטן'], 'כריך', ['לחם מלא']));
  assert.ok(flagged(['חלב'], 'שקשוקה', ['גבינה בולגרית']));
  assert.ok(flagged(['ביצים'], 'סלט טונה', ['מיונז']));
});

test('look-alikes are not flagged', () => {
  assert.equal(flagged(['eggs'], 'Roasted eggplant'), false);
  assert.equal(flagged(['nuts'], 'Butternut soup', ['nutmeg', 'coconut milk']), false);
  assert.equal(flagged(['milk'], 'Smoothie', ['almond milk', 'peanut butter']), false);
  assert.equal(flagged(['חלב'], 'שייק', ['אבקת חלבון']), false);
  assert.equal(flagged(['gluten'], 'Snack', ['rice cakes', 'buckwheat']), false);
  assert.equal(flagged(['fish'], 'Beef carpaccio'), false);
  assert.equal(flagged(['דגים'], 'קערה', ['דגני בוקר']), false);
});

test('free-from versions are allowed', () => {
  assert.equal(flagged(['gluten'], 'Chicken', ['gluten-free pasta']), false);
  assert.equal(flagged(['lactose'], 'Coffee', ['lactose-free milk']), false);
  assert.equal(flagged(['גלוטן'], 'כריך', ['לחם ללא גלוטן']), false);
});

test('an allergy with no family is searched as written (and its plural)', () => {
  assert.ok(flagged(['kiwis'], 'Fruit salad', ['kiwi']));
  assert.ok(flagged(['strawberries'], 'Yogurt', ['strawberry jam']));
  assert.equal(flagged(['kiwi'], 'Fruit salad', ['apple']), false);
});

test('peanuts alone do not ban almonds; "nuts" bans both', () => {
  assert.equal(flagged(['peanuts'], 'Snack', ['almonds']), false);
  assert.ok(flagged(['nuts'], 'Snack', ['peanut butter']));
  assert.ok(flagged(['nuts'], 'Snack', ['almonds']));
});

test('the AI check fails closed', async () => {
  const plan = menuWith('Salad', ['lettuce']);
  const env = {};
  // not configured → not safe
  assert.equal((await auditMenuWithModel({ plan, allergies: ['nuts'] }, { env })).ok, false);

  const answer = (body, ok = true) => async () => ({ ok, status: ok ? 200 : 500, json: async () => body, text: async () => '' });
  const wrap = (content) => ({ choices: [{ message: { content: JSON.stringify(content) } }] });
  const deps = (fetchImpl) => ({ env: {}, fetchImpl, legacy: { url: 'https://model.example/chat', headers: {} } });

  const safe = await auditMenuWithModel({ plan, allergies: ['nuts'] }, deps(answer(wrap({ safe: true, problems: [] }))));
  const flaggedResult = await auditMenuWithModel({ plan, allergies: ['nuts'] }, deps(answer(wrap({ safe: false, problems: [{ dish: 'Salad', ingredient: 'dressing', reason: 'may contain nuts' }] }))));
  const broken = await auditMenuWithModel({ plan, allergies: ['nuts'] }, deps(answer({ choices: [{ message: { content: 'not json' } }] })));
  const down = await auditMenuWithModel({ plan, allergies: ['nuts'] }, deps(answer({}, false)));

  assert.deepEqual(safe, { ok: true });
  assert.equal(flaggedResult.ok, false);
  assert.equal(flaggedResult.reason, 'allergy_check_flagged');
  assert.equal(broken.ok, false);
  assert.equal(down.ok, false);
  const threw = await auditMenuWithModel({ plan, allergies: ['nuts'] }, deps(async () => { throw new Error('network'); }));
  assert.equal(threw.ok, false);
});

test('the AI check prompt carries the allergies, the diet rules and the menu', () => {
  const { userPrompt } = buildAuditPrompt({ plan: menuWith('Salad', ['lettuce']), allergies: ['nuts'], limitations: ['vegetarian'] });
  assert.match(userPrompt, /ALLERGIES: nuts/);
  assert.match(userPrompt, /DIET RULES: vegetarian/);
  assert.match(userPrompt, /lettuce/);
});
