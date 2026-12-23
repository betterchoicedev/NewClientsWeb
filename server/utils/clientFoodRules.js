/**
 * The client's diet and food notes as plain sentences for a meal-plan prompt.
 *
 * `client_preference` stores the foods a client does NOT like under `dietary_preferences`.
 * Sent as raw JSON that reads like a list of foods they want, so it is spelled out here.
 * The meal-plan builder has the same rules (NewDietitianWeb, UserPreferences.constraint_text).
 */

// "balanced" adds no rule. "other" is described by the client in diet_description.
const DIET_STYLES = {
  high_protein: 'high protein',
  low_carb: 'low carb',
  keto: 'keto (very low carb)',
  endurance: 'endurance training (more carbs)',
};

// Sign-ups from this day on answered "Any foods you don't like?". Before that the same field
// answered an open question, so a plain list of foods could just as well be what they like.
const DISLIKES_QUESTION_SINCE = '2026-11-30';
const MAX_CHARS = 600;
const EMPTY = new Set(['', 'none', 'null', '[]', '{}', '[object object]']);

function words(value) {
  const text = (Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : '')
    .replace(/\s+/g, ' ').trim().slice(0, MAX_CHARS);
  return EMPTY.has(text.toLowerCase()) ? '' : text;
}

function asObject(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : raw;
  } catch {
    return raw;
  }
}

/** → array of sentences, or null when the client saved nothing usable. */
function clientFoodRules(clientPreference, signedUpAt) {
  const prefs = asObject(clientPreference);
  const out = [];
  let notes;
  if (prefs && typeof prefs === 'object' && !Array.isArray(prefs)) {
    const style = DIET_STYLES[String(prefs.diet_style || '').trim().toLowerCase()];
    const diet = [style, words(prefs.diet_description)].filter(Boolean).join('; ');
    if (diet) out.push(`The client follows this diet, and every dish must fit it completely: ${diet}`);
    const other = words(prefs.text) || words(prefs.preferences);
    if (other) out.push(`Food preferences: ${other}`);
    notes = words(prefs.dietary_preferences);
  } else {
    notes = words(prefs);
  }
  if (notes) {
    const signedUp = signedUpAt instanceof Date ? signedUpAt.toISOString() : String(signedUpAt || '');
    out.push(signedUp.slice(0, 10) >= DISLIKES_QUESTION_SINCE
      ? `Answer to "Any foods you don't like?": ${notes} (foods named here are foods to AVOID, unless the client says they eat or like them, or describes a diet they follow)`
      : `Food notes in the client's own words: ${notes} (avoid only what the client says they do not like or eat)`);
  }
  return out.length ? out : null;
}

const FOOD_SAFETY_RULE = 'FOOD SAFETY: This comes before the client\'s diet and requests. Meat, poultry, fish and eggs are always cooked, and milk, yogurt and cheese are always pasteurised, even when the client asks for raw food.';

module.exports = { clientFoodRules, FOOD_SAFETY_RULE, DISLIKES_QUESTION_SINCE };
