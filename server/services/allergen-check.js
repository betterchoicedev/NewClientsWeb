/**
 * Allergy safety for menus our own server writes (week menus).
 *
 * Two layers, both fail closed (when in doubt the menu is dropped, never shown):
 *  1. A word check. Each allergy the client named is widened to the foods that usually
 *     contain it ("nuts" → almond, pesto, marzipan, …; "sesame" → tahini, hummus, halva, …),
 *     in English and Hebrew, and every dish title and ingredient is searched for them.
 *  2. A second AI pass that reads the finished menu against the allergies and diet rules and
 *     lists anything that contains, or usually contains, them (sauces, breads, spreads).
 *     If that pass fails or is unsure, the menu is dropped.
 */

const { postChatCompletion, chatTarget } = require('./llmProvider');

const HEBREW_PREFIX = '[והבלמשכ]?';
const isHebrew = (s) => /[\u0590-\u05FF]/.test(s);
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tidy = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

/** term at the start of a word (any ending, so plurals match; Hebrew may carry a one-letter prefix). */
function wordStart(term) {
  const t = escape(tidy(term));
  return isHebrew(term)
    ? new RegExp(`(?:^|[^\\u0590-\\u05FF])${HEBREW_PREFIX}${t}`)
    : new RegExp(`(?:^|[^a-z])${t}`);
}

/**
 * label     shown in logs
 * triggers  words in the client's allergy text that switch this family on
 * foods     words in a menu that mean the food is (or usually is) in the dish
 * except    words that look like a food here but are not (eggplant, coconut milk, protein)
 * free      markers that make one ingredient safe ("gluten-free pasta")
 */
const ALLERGEN_FAMILIES = [
  {
    label: 'peanut',
    triggers: ['peanut', 'groundnut', 'nut', 'nuts', 'בוטן', 'בוטנים', 'אגוז', 'אגוזים'],
    foods: ['peanut', 'groundnut', 'bamba', 'satay', 'arachis', 'בוטן', 'במבה'],
    except: [],
    free: ['peanut free', 'peanut-free', 'ללא בוטנים'],
  },
  {
    label: 'tree nut',
    triggers: ['nut', 'nuts', 'tree nut', 'almond', 'walnut', 'cashew', 'pecan', 'hazelnut', 'pistachio', 'אגוז', 'אגוזים', 'שקד', 'שקדים'],
    foods: [
      'nut', 'nuts', 'almond', 'walnut', 'cashew', 'pecan', 'hazelnut', 'pistachio', 'macadamia', 'brazil nut', 'pine nut',
      'pignoli', 'nut butter', 'praline', 'marzipan', 'nougat', 'nutella', 'pesto', 'baklava', 'frangipane', 'amaretti',
      'gianduja', 'trail mix', 'אגוז', 'שקד', 'קשיו', 'פקאן', 'לוז', 'פיסטוק', 'מקדמיה', 'צנובר', 'מרציפן', 'נוגט', 'פסטו',
      'בקלאווה',
    ],
    except: ['nutmeg', 'nutrition', 'nutritional', 'nutrient', 'butternut', 'coconut', 'water chestnut', 'אגוז מוסקט'],
    free: ['nut free', 'nut-free', 'ללא אגוזים'],
  },
  {
    label: 'sesame',
    triggers: ['sesame', 'tahini', 'tahina', 'שומשום', 'טחינה'],
    foods: [
      'sesame', 'tahini', 'tahina', 'halva', 'halvah', 'hummus', 'houmous', 'baba ganoush', 'baba ghanoush', 'zaatar', "za'atar",
      'gomasio', 'שומשום', 'טחינה', 'חלבה', 'חומוס', 'זעתר', 'באבא גנוש',
    ],
    except: [],
    free: ['sesame free', 'sesame-free', 'ללא שומשום'],
  },
  {
    label: 'gluten',
    triggers: ['gluten', 'wheat', 'celiac', 'coeliac', 'גלוטן', 'חיטה', 'צליאק', 'צליאקיה'],
    foods: [
      'wheat', 'flour', 'bread', 'pita', 'pitta', 'baguette', 'bagel', 'toast', 'croissant', 'pasta', 'spaghetti', 'penne',
      'fusilli', 'macaroni', 'lasagna', 'lasagne', 'noodle', 'couscous', 'bulgur', 'bulghur', 'freekeh', 'semolina', 'barley',
      'rye', 'spelt', 'seitan', 'cracker', 'breadcrumb', 'panko', 'schnitzel', 'tortilla', 'wrap', 'pizza', 'muffin',
      'pancake', 'waffle', 'cake', 'cookie', 'biscuit', 'cereal', 'granola', 'oat', 'matzah', 'matzo', 'soy sauce', 'beer',
      'malt', 'ptitim', 'פיתה', 'לחם', 'טוסט', 'פסטה', 'קוסקוס', 'בורגול', 'פריקה', 'סולת', 'שעורה', 'שיפון', 'כוסמין', 'קמח',
      'פתיתים', 'לחמני', 'בייגל', 'קרקר', 'שניצל', 'טורטיה', 'מצה', 'עוגה', 'עוגי', 'פנקייק', 'גרנולה', 'שיבולת', 'דגני',
      'פירורי לחם', 'רוטב סויה',
    ],
    except: ['buckwheat', 'rice cake', 'rice cracker', 'rice noodle', 'corn tortilla', 'rice paper', 'כוסמת'],
    free: ['gluten free', 'gluten-free', 'ללא גלוטן'],
  },
  {
    label: 'milk',
    triggers: ['milk', 'dairy', 'lactose', 'casein', 'whey', 'חלב', 'לקטוז', 'מוצרי חלב'],
    foods: [
      'milk', 'cheese', 'yogurt', 'yoghurt', 'butter', 'cream', 'labneh', 'labane', 'cottage', 'ricotta', 'mozzarella', 'feta',
      'parmesan', 'halloumi', 'cheddar', 'gouda', 'brie', 'mascarpone', 'whey', 'casein', 'kefir', 'ghee', 'ice cream',
      'latte', 'cappuccino', 'tzatziki', 'skyr', 'quark', 'custard', 'bechamel', 'béchamel', 'paneer', 'חלב', 'גבינ',
      'יוגורט', 'לבנה', 'קוטג', 'חמאה', 'שמנת', 'ריקוטה', 'מוצרלה', 'פטה', 'בולגרית', 'צפתית', 'פרמזן', 'חלומי', 'שוקו',
      'גלידה', 'קפיר', 'מעדן',
    ],
    except: [
      'coconut milk', 'almond milk', 'soy milk', 'oat milk', 'rice milk', 'cashew milk', 'peanut butter', 'almond butter',
      'nut butter', 'cashew butter', 'cocoa butter', 'butternut', 'butter bean', 'cream of tartar', 'coconut cream',
      'חלבון', 'חלב קוקוס', 'חלב שקדים', 'חלב סויה', 'חלב שיבולת', 'חמאת בוטנים', 'חמאת שקדים',
    ],
    free: ['dairy free', 'dairy-free', 'lactose free', 'lactose-free', 'vegan', 'ללא לקטוז', 'ללא חלב', 'טבעוני', 'פרווה'],
  },
  {
    label: 'egg',
    triggers: ['egg', 'eggs', 'ביצה', 'ביצים'],
    foods: [
      'egg', 'omelette', 'omelet', 'shakshuka', 'frittata', 'mayonnaise', 'mayo', 'aioli', 'meringue', 'quiche', 'custard',
      'hollandaise', 'carbonara', 'challah', 'brioche', 'ביצה', 'ביצים', 'חביתה', 'שקשוקה', 'מיונז', 'פריטטה', 'חלה', 'מרנג',
    ],
    except: ['eggplant', 'חציל'],
    free: ['egg free', 'egg-free', 'eggless', 'vegan mayo', 'ללא ביצים'],
  },
  {
    label: 'fish',
    triggers: ['fish', 'דג', 'דגים'],
    foods: [
      'fish', 'salmon', 'tuna', 'cod', 'tilapia', 'sardine', 'anchov', 'mackerel', 'trout', 'sea bass', 'seabass', 'sea bream',
      'denis', 'halibut', 'hake', 'herring', 'haddock', 'pollock', 'carp', 'mullet', 'caviar', 'roe', 'fish sauce',
      'worcestershire', 'caesar', 'surimi', 'דג', 'סלמון', 'טונה', 'אמנון', 'סרדין', 'אנשובי', 'מקרל', 'פורל', 'לברק', 'דניס',
      'הרינג', 'מושט', 'בקלה', 'נסיכת הנילוס', 'קרפיון',
    ],
    except: ['carpaccio', 'codium', 'דגני', 'דגנים', 'דגן'],
    free: [],
  },
  {
    label: 'shellfish',
    triggers: ['shellfish', 'crustacean', 'seafood', 'shrimp', 'prawn', 'פירות ים', 'שרימפס', 'סרטנים'],
    foods: [
      'shrimp', 'prawn', 'crab', 'lobster', 'crayfish', 'langoustine', 'mussel', 'clam', 'oyster', 'scallop', 'calamari',
      'squid', 'octopus', 'seafood', 'שרימפס', 'סרטן', 'לובסטר', 'מולים', 'קלמרי', 'תמנון', 'צדפ', 'פירות ים',
    ],
    except: [],
    free: [],
  },
  {
    label: 'soy',
    triggers: ['soy', 'soya', 'סויה'],
    foods: ['soy', 'soya', 'tofu', 'edamame', 'tempeh', 'miso', 'natto', 'tamari', 'teriyaki', 'סויה', 'טופו', 'אדממה', 'טמפה', 'מיסו'],
    except: [],
    free: ['soy free', 'soy-free', 'ללא סויה'],
  },
];

const NONE_WORDS = new Set(['none', 'no', 'n/a', 'na', 'nothing', 'nope', 'אין', 'ללא', 'לא', 'אין אלרגיות', '-']);

/** food_allergies as stored (array, or one text, from one or more sources) → tidy items. */
function allergyItems(...sources) {
  const out = new Set();
  for (const raw of sources) {
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,;\n/]+/) : [];
    for (const item of list) {
      const term = tidy(item);
      if (term.length < 2 || NONE_WORDS.has(term)) continue;
      out.add(term);
    }
  }
  return [...out];
}

/**
 * The rules to check a menu against: one per matched family, plus one for each allergy word
 * that matched no family (kiwi, mustard, …), which is searched as it was written.
 */
function allergenRules(...sources) {
  const items = allergyItems(...sources);
  const rules = [];
  const used = new Set();
  for (const item of items) {
    const families = ALLERGEN_FAMILIES.filter((f) => f.triggers.some((t) => wordStart(t).test(item)));
    for (const f of families) {
      if (used.has(f.label)) continue;
      used.add(f.label);
      rules.push({ label: f.label, foods: f.foods, except: f.except, free: f.free });
    }
    if (!families.length) {
      const words = [item];
      // "strawberries" → also "strawberr"; "kiwis" → "kiwi"
      if (/^[a-z ]+ies$/.test(item)) words.push(item.slice(0, -3));
      else if (/^[a-z ]+s$/.test(item) && item.length > 3) words.push(item.slice(0, -1));
      rules.push({ label: item, foods: words, except: [], free: [] });
    }
  }
  return rules;
}

/** Every piece of text a client reads in a menu: titles, protein sources, ingredient names. */
function menuPieces(plan) {
  const meals = Array.isArray(plan?.meals) ? plan.meals : [];
  const pieces = [];
  for (const m of meals) {
    for (const part of [m?.main, m?.alternative]) {
      if (!part) continue;
      pieces.push(part.meal_title, part.main_protein_source);
      for (const ing of Array.isArray(part.ingredients) ? part.ingredients : []) pieces.push(ing?.item, ing?.household_measure);
    }
  }
  return pieces.map(tidy).filter(Boolean);
}

/** → [{ allergy, food, text }] for every piece that hits a rule; [] when the menu is clean. */
function findAllergenHits(plan, rules) {
  const hits = [];
  for (const text of menuPieces(plan)) {
    for (const rule of rules) {
      if (rule.free.some((marker) => text.includes(tidy(marker)))) continue;
      let cleaned = text;
      for (const ex of rule.except) cleaned = cleaned.split(tidy(ex)).join(' ');
      const food = rule.foods.find((f) => wordStart(f).test(cleaned));
      if (food) hits.push({ allergy: rule.label, food, text });
    }
  }
  return hits;
}

/** The words to name in the menu-writing prompt: "nuts → almond, walnut, pesto, …". */
function allergenPromptLines(rules) {
  return rules.map((r) => `${r.label}: never use ${r.foods.slice(0, 40).join(', ')}`);
}

// ── Second pass: the model checks the finished menu ───────────────────────────

const auditSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['safe', 'problems'],
  properties: {
    safe: { type: 'boolean' },
    problems: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['dish', 'ingredient', 'reason'],
        properties: { dish: { type: 'string' }, ingredient: { type: 'string' }, reason: { type: 'string' } },
      },
    },
  },
};

function buildAuditPrompt({ plan, allergies, limitations }) {
  const systemPrompt = `
You are a strict food-safety checker for a clinical dietitian. You receive a one-day menu and a client's food allergies and diet rules.
Check every dish and every ingredient, in any language. Flag an item when it:
- contains one of the allergens, in any form or amount, or
- usually contains it even if not written (sauces, dressings, spreads, breads, pastries, processed or ready-made foods, spice mixes), or
- may contain it and the menu does not say it is a free-from version, or
- breaks one of the diet rules.
When you are not sure, flag it. Set "safe" to true only when nothing is flagged.
`;
  const userPrompt = `
ALLERGIES: ${allergies.length ? allergies.join(', ') : 'none'}
DIET RULES: ${limitations.length ? limitations.join(', ') : 'none'}

MENU:
${JSON.stringify(plan)}
`;
  return { systemPrompt, userPrompt };
}

/**
 * Asks the model whether the menu is safe for this client. → { ok: true } or
 * { ok: false, reason, problems }. Never throws: any failure counts as not safe.
 */
async function auditMenuWithModel({ plan, allergies = [], limitations = [] }, { fetchImpl = fetch, env = process.env, legacy = null } = {}) {
  try {
    if (!chatTarget({ role: 'mealPlan', legacy, env })) return { ok: false, reason: 'allergy_check_unavailable', problems: [] };
    const { systemPrompt, userPrompt } = buildAuditPrompt({ plan, allergies, limitations });
    const response = await postChatCompletion({
      role: 'mealPlan',
      kind: 'text',
      legacy,
      env,
      fetchImpl,
      body: {
        messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
        response_format: { type: 'json_schema', json_schema: { name: 'menu_safety', strict: true, schema: auditSchema } },
        temperature: 0,
        max_tokens: 2000,
      },
    });
    if (!response || !response.ok) return { ok: false, reason: 'allergy_check_failed', problems: [] };
    const data = await response.json();
    const parsed = JSON.parse(data?.choices?.[0]?.message?.content || 'null');
    if (!parsed || typeof parsed.safe !== 'boolean' || !Array.isArray(parsed.problems)) {
      return { ok: false, reason: 'allergy_check_failed', problems: [] };
    }
    if (!parsed.safe || parsed.problems.length) return { ok: false, reason: 'allergy_check_flagged', problems: parsed.problems };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'allergy_check_failed', problems: [] };
  }
}

/** Diet rules as stored (array or text) → tidy items, "none" dropped. */
function limitationItems(...sources) {
  return allergyItems(...sources);
}

module.exports = {
  ALLERGEN_FAMILIES,
  allergyItems,
  limitationItems,
  allergenRules,
  findAllergenHits,
  allergenPromptLines,
  buildAuditPrompt,
  auditMenuWithModel,
};
