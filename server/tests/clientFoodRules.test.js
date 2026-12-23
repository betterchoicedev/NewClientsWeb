// Run: node --test tests/clientFoodRules.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const { clientFoodRules } = require('../utils/clientFoodRules');
const { buildWeekVariantPrompt } = require('../services/meal-plan-week');

test('disliked foods are named as foods to avoid, and the diet is a rule', () => {
  const rules = clientFoodRules({ diet_style: 'other', diet_description: 'Animal based \n only', dietary_preferences: 'Onion, Tofu', coach_tone: 'strict' }, '2026-12-23T10:00:00Z');
  assert.equal(rules.length, 2);
  assert.match(rules[0], /every dish must fit it completely: Animal based only/);
  assert.match(rules[1], /Onion, Tofu \(foods named here are foods to AVOID/);
  assert.doesNotMatch(rules.join(), /strict$/);
});

test('before the question changed, a plain list is not read as foods to avoid', () => {
  for (const signedUp of ['2026-06-15T08:00:00Z', null, undefined]) {
    const [rule] = clientFoodRules({ dietary_preferences: 'eggs, meat, fish' }, signedUp);
    assert.match(rule, /own words: eggs, meat, fish/);
    assert.doesNotMatch(rule, /AVOID/);
  }
});

test('named diets are rules, balanced and broken answers are not', () => {
  assert.match(clientFoodRules({ diet_style: 'keto' })[0], /keto/);
  assert.match(clientFoodRules('{"diet_style":"low_carb"}')[0], /low carb/);
  for (const empty of [null, {}, { diet_style: 'balanced' }, '[object Object]', { dietary_preferences: '[object Object]' }]) {
    assert.equal(clientFoodRules(empty), null);
  }
});

test('the week prompt carries the food safety rule', () => {
  assert.match(buildWeekVariantPrompt({ basePlan: { meals: [] } }).systemPrompt, /always cooked.*pasteurised/);
});
