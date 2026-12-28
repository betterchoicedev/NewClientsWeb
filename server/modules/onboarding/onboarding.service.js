/**
 * Onboarding persistence: draft, commit (compensating dual-write), status, access-code redeem.
 * clientDB = main Supabase; adminDB = chat Supabase (separate projects).
 */
const crypto = require('crypto');
const { createAndSaveOnboardingMealPlanForUser } = require('../../services/ai.service');
const { buildMealPlanStructure, sortMealPlanStructure, normalizeMealPlanStructureForDb } = require('../../utils/mealStructure');
const { formatMacrosGramStrings } = require('../../utils/nutritionFormats');
const {
  FREE_MONTH_FLOW,
  TRIAL_EXPIRED_STATUS,
  getUserPaywallFlow,
  isCardRequired,
  freeMonthState,
  freeMonthEntitlement,
  expireFreeMonthForUser,
  loadFreeMonthProgress,
} = require('../../services/paywall-flow');
const { loadDietitian, applyDietitianOverrides } = require('../../services/dietitian-invite');
const { recordCodeUse } = require('../../services/code-redemptions');

const VALID_PHASES = new Set(['welcome', 'products', 'promo', 'payment', 'questions', 'committing', 'pwa', 'finalizing', 'done']);
const MAX_DRAFT_BYTES = 48 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;


const ACTIVITY_MULT = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  very: 1.725,
  extra: 1.9,
};

function isEmpty(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string' && v.trim() === '') return true;
  if (Array.isArray(v) && v.length === 0) return true;
  return false;
}

function calculateAgeFromDob(dob) {
  if (!dob) return null;
  let y, m, d;
  if (/^\d{4}-\d{2}-\d{2}/.test(dob)) {
    [y, m, d] = dob.split('-').map(Number);
  } else if (/^\d{2}-\d{2}-\d{4}$/.test(dob)) {
    const parts = dob.split('-').map(Number);
    d = parts[0];
    m = parts[1];
    y = parts[2];
  } else {
    return null;
  }
  const birth = new Date(y, m - 1, d);
  if (Number.isNaN(birth.getTime())) return null;
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const md = today.getMonth() - birth.getMonth();
  if (md < 0 || (md === 0 && today.getDate() < birth.getDate())) age -= 1;
  return age >= 0 && age < 150 ? age : null;
}

function toYYYYMMDD(dob) {
  if (!dob) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(dob)) return dob.slice(0, 10);
  if (/^\d{2}-\d{2}-\d{4}$/.test(dob)) {
    const [d, m, y] = dob.split('-');
    return `${y}-${m}-${d}`;
  }
  return null;
}

function normalizePhone(phone, countryCode = '+972') {
  if (!phone || !String(phone).trim()) return null;
  let p = String(phone).replace(/[\s\-().]/g, '');
  if (p.startsWith('0') && countryCode === '+972') {
    p = countryCode + p.substring(1);
  } else if (!p.startsWith('+')) {
    p = (countryCode || '+972') + p;
  }
  return p;
}

const PHONE_DIGIT_RULES = {
  '+972': { min: 9, max: 9, inputMaxLength: 10, stripLeadingZero: true },
};

const DEFAULT_PHONE_DIGIT_RULE = { min: 7, max: 15 };

function getPhoneDigitRule(countryCode = '+972') {
  return PHONE_DIGIT_RULES[countryCode] || DEFAULT_PHONE_DIGIT_RULE;
}

function normalizeLocalPhoneDigits(phone, countryCode = '+972') {
  let digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  const rule = getPhoneDigitRule(countryCode);
  if (rule.stripLeadingZero && digits.startsWith('0')) {
    digits = digits.substring(1);
  }
  return digits;
}

function phoneDigitValidationMessage(countryCode = '+972') {
  const rule = getPhoneDigitRule(countryCode);
  if (rule.stripLeadingZero && rule.min === rule.max) {
    return `Enter ${rule.min} digits without the leading 0 (e.g. 501234567)`;
  }
  const { min, max } = rule;
  if (min === max) return `Phone number must be exactly ${min} digits`;
  return `Phone number must be ${min}–${max} digits`;
}

function isDigitsOnlyPhone(phone, countryCode = '+972') {
  const localDigits = normalizeLocalPhoneDigits(phone, countryCode);
  const { min, max } = getPhoneDigitRule(countryCode);
  return localDigits.length >= min && localDigits.length <= max;
}

async function isPhoneTaken(phone, userId, userCode, { clientDB, adminDB }) {
  if (!phone) return false;

  const { data: clientData } = await clientDB
    .from('clients')
    .select('phone, user_id')
    .eq('phone', phone)
    .maybeSingle();
  if (clientData && clientData.user_id !== userId) return true;

  if (!adminDB) return false;

  const { data: byPhone } = await adminDB
    .from('chat_users')
    .select('phone_number, user_code')
    .eq('phone_number', phone)
    .maybeSingle();
  const { data: byWA } = await adminDB
    .from('chat_users')
    .select('whatsapp_number, user_code')
    .eq('whatsapp_number', phone)
    .maybeSingle();
  const chatUserData = byPhone || byWA;
  if (!chatUserData) return false;
  if (userCode && chatUserData.user_code === userCode) return false;
  return true;
}

function normalizeGoalValue(goal) {
  if (!goal) return '';
  const raw = String(goal).trim();
  const values = new Set([
    'lose', 'cut', 'maintain', 'gain', 'muscle', 'improve_performance', 'improve_health',
  ]);
  if (values.has(raw)) return raw;
  const aliases = {
    lose_weight: 'lose',
    gain_weight: 'gain',
    maintain_weight: 'maintain',
    build_muscle: 'muscle',
  };
  if (aliases[raw] || aliases[raw.toLowerCase()]) return aliases[raw] || aliases[raw.toLowerCase()];
  const lookup = {
    'lose weight': 'lose',
    'lose fat, keep muscle': 'cut',
    'maintain weight': 'maintain',
    'gain weight': 'gain',
    'build muscle': 'muscle',
    'improve performance': 'improve_performance',
    'improve health': 'improve_health',
    'ירידה במשקל': 'lose',
    'ירידה בשומן תוך שמירה על שריר': 'cut',
    'שמירה על משקל': 'maintain',
    'עלייה במשקל': 'gain',
    'בניית שרירים': 'muscle',
    'שיפור ביצועים': 'improve_performance',
    'שיפור בריאות': 'improve_health',
  };
  if (lookup[raw]) return lookup[raw];
  const lower = raw.toLowerCase();
  if (lookup[lower]) return lookup[lower];
  return '';
}

function calculateBMR(age, gender, weightKg, heightCm) {
  if (!age || !gender || !weightKg || !heightCm) return null;
  const w = Number(weightKg);
  const h = Number(heightCm);
  if (gender === 'male') return 88.362 + 13.397 * w + 4.799 * h - 5.677 * age;
  if (gender === 'female') return 447.593 + 9.247 * w + 3.098 * h - 4.330 * age;
  return 88.362 + 13.397 * w + 4.799 * h - 5.677 * age;
}

function recomputeDailyCalories(answers) {
  const age = calculateAgeFromDob(answers.date_of_birth);
  const gender = answers.gender === 'other' ? 'male' : answers.gender;
  const weightKg = answers.weight_kg != null && answers.weight_kg !== '' ? parseFloat(answers.weight_kg) : null;
  const heightCm = answers.height_cm != null && answers.height_cm !== '' ? parseFloat(answers.height_cm) : null;
  const bmr = calculateBMR(age, gender, weightKg, heightCm);
  if (!bmr) return null;
  let tdee = bmr * (ACTIVITY_MULT[answers.activity_level] || 1.2);
  const goal = answers.goal;
  if (goal === 'lose' || goal === 'cut') tdee -= 500;
  else if (goal === 'gain' || goal === 'muscle') tdee += 300;
  return Math.round(Math.max(1200, Math.min(6000, tdee)));
}

function recomputeMacros(calories, goal) {
  if (!calories) return { protein: null, carbs: null, fat: null };
  let pPct = 0.3;
  let cPct = 0.4;
  let fPct = 0.3;
  if (goal === 'muscle' || goal === 'cut') {
    pPct = 0.35;
    cPct = 0.35;
    fPct = 0.3;
  }
  return {
    protein: Math.round((calories * pPct) / 4),
    carbs: Math.round((calories * cPct) / 4),
    fat: Math.round((calories * fPct) / 9),
  };
}

function clampClientCalories(answers) {
  const serverCal = recomputeDailyCalories(answers);
  const clientCal = answers.daily_calories != null ? Number(answers.daily_calories) : null;
  let dailyCalories = serverCal;
  if (serverCal == null && clientCal != null && Number.isFinite(clientCal)) {
    dailyCalories = Math.round(Math.max(1200, Math.min(6000, clientCal)));
  } else if (serverCal != null && clientCal != null && Number.isFinite(clientCal)) {
    // Allow mild client tweak within ±15% of server computation
    const lo = Math.round(serverCal * 0.85);
    const hi = Math.round(serverCal * 1.15);
    dailyCalories = Math.round(Math.max(lo, Math.min(hi, clientCal)));
  }
  let macros = recomputeMacros(dailyCalories, answers.goal);
  if (
    answers.macros
    && answers.macros.protein != null
    && answers.macros.carbs != null
    && answers.macros.fat != null
  ) {
    macros = {
      protein: Number(answers.macros.protein) || 0,
      carbs: Number(answers.macros.carbs) || 0,
      fat: Number(answers.macros.fat) || 0,
    };
  }
  return { dailyCalories, macros };
}

async function generateUniqueUserCode(clientDB) {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (let attempts = 0; attempts < 100; attempts++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += letters.charAt(crypto.randomInt(0, letters.length));
    }
    const { data } = await clientDB.from('clients').select('user_code').eq('user_code', code).maybeSingle();
    if (!data) return code;
  }
  throw new Error('Failed to generate unique user code');
}

async function resolveSkipPayment(userId, { clientDB }) {
  if (!userId || !UUID_RE.test(String(userId))) return false;
  try {
    if (clientDB?.auth?.admin?.getUserById) {
      const { data, error } = await clientDB.auth.admin.getUserById(userId);
      if (!error && data?.user) {
        const meta = data.user.user_metadata || {};
        const app = data.user.app_metadata || {};
        if (meta.skip_pricing === true || app.skip_pricing === true) return true;
      }
    }
  } catch (e) {
    console.warn('resolveSkipPayment auth lookup failed:', e?.message || e);
  }
  return false;
}

async function ensureClientAndChatUser(userId, { clientDB, adminDB, email }) {
  const { data: existing, error } = await clientDB
    .from('clients')
    .select('id, user_id, user_code, email, onboarding_completed, subscription_status, subscription_type')
    .eq('user_id', userId)
    .maybeSingle();

  if (error && error.code !== 'PGRST116') throw error;
  if (existing?.user_code) {
    if (adminDB) {
      const { data: chat } = await adminDB.from('chat_users').select('id, user_code').eq('user_code', existing.user_code).maybeSingle();
      if (!chat) {
        await adminDB.from('chat_users').insert([{
          user_code: existing.user_code,
          email: existing.email || email || null,
          updated_at: new Date().toISOString(),
        }]);
      }
    }
    return existing;
  }

  const userCode = await generateUniqueUserCode(clientDB);
  const insertRow = {
    user_id: userId,
    user_code: userCode,
    email: email || null,
    status: 'active',
    onboarding_completed: false,
    updated_at: new Date().toISOString(),
  };

  const { data: created, error: insertErr } = await clientDB.from('clients').insert([insertRow]).select().single();
  if (insertErr) throw insertErr;

  if (adminDB) {
    const { error: chatErr } = await adminDB.from('chat_users').insert([{
      user_code: userCode,
      email: email || null,
      updated_at: new Date().toISOString(),
    }]);
    if (chatErr) {
      console.error('ensureClientAndChatUser: chat_users insert failed, compensating clients delete', chatErr);
      await clientDB.from('clients').delete().eq('user_id', userId);
      throw new Error('Failed to create chat_users row');
    }
  }

  return created;
}

/**
 * Flat text keys the chat prompt renders key by key (the AI server's format_client_preference
 * skips nested values), besides the diet style and the free-text food preferences.
 */
const COACH_PREFERENCE_KEYS = ['coach_tone', 'coach_focus', 'coach_checkins', 'coach_about'];

/**
 * `client_preference` (clients and chat_users): the free-text food preferences, the diet
 * style, "Other: describe your diet", "I already have a meal plan" and the coach set-up
 * choices, all as flat keys. Undefined when the answers carry none of them.
 */
function buildClientPreference(answers = {}) {
  const prefs = {};
  if (answers.client_preference) prefs.dietary_preferences = String(answers.client_preference).trim();
  if (answers.diet_style) prefs.diet_style = String(answers.diet_style).trim();
  if (typeof answers.diet_description === 'string' && answers.diet_description.trim()) {
    prefs.diet_description = answers.diet_description.trim();
  }
  if (answers.has_own_plan === true || answers.has_own_plan === 'true') prefs.has_own_plan = true;
  for (const key of COACH_PREFERENCE_KEYS) {
    const value = answers[key];
    if (typeof value === 'string' && value.trim()) prefs[key] = value.trim();
  }
  return Object.keys(prefs).length ? prefs : undefined;
}

function mapAnswersToPayloads(answers = {}, { markOnboardingDone = false } = {}) {
  const age = calculateAgeFromDob(answers.date_of_birth);
  const birthDate = toYYYYMMDD(answers.date_of_birth);
  const phone = normalizePhone(answers.phone, answers.phoneCountryCode || '+972');
  const fullName = `${answers.first_name || ''} ${answers.last_name || ''}`.trim() || null;
  const weightKg = answers.weight_kg != null && answers.weight_kg !== '' ? parseFloat(answers.weight_kg) : null;
  const heightCm = answers.height_cm != null && answers.height_cm !== '' ? parseFloat(answers.height_cm) : null;
  const targetWeight = answers.target_weight != null && answers.target_weight !== '' ? parseFloat(answers.target_weight) : null;
  const { dailyCalories, macros } = clampClientCalories(answers);
  const mealPlanStructure = buildMealPlanStructure({
    ...answers,
    daily_calories: dailyCalories,
    macros,
  });
  const genderForBmr = answers.gender === 'other' ? 'male' : answers.gender;
  const bmr = calculateBMR(age, genderForBmr, weightKg, heightCm);

  const regionValue =
    answers.region === 'other' && answers.region_other
      ? String(answers.region_other).trim()
      : answers.region || null;

  const genderValue =
    answers.gender === 'other' && answers.gender_other
      ? String(answers.gender_other).trim()
      : answers.gender || null;

  const mergeOtherList = (list, otherText) => {
    const arr = Array.isArray(list) ? [...list] : [];
    const filtered = arr.filter((v) => v !== 'other');
    if (arr.includes('other') && otherText && String(otherText).trim()) {
      filtered.push(String(otherText).trim());
    }
    return filtered.length ? filtered : (arr.length ? arr.filter((v) => v !== 'other') : null);
  };

  const foodAllergiesArr = mergeOtherList(answers.food_allergies, answers.allergies_other);
  const foodAllergies = foodAllergiesArr && foodAllergiesArr.length ? foodAllergiesArr.join(', ') : null;
  
  const foodLimitationsArr = mergeOtherList(answers.food_limitations, answers.limitations_other);
  const foodLimitations = foodLimitationsArr && foodLimitationsArr.length ? foodLimitationsArr.join(', ') : null;

  const clientData = {
    onboarding_completed: false,
    updated_at: new Date().toISOString(),
  };
  if (answers.first_name) clientData.first_name = answers.first_name;
  if (answers.last_name) clientData.last_name = answers.last_name;
  if (fullName) clientData.full_name = fullName;
  if (phone) clientData.phone = phone;
  if (answers.language) clientData.user_language = answers.language;
  if (answers.city) clientData.city = answers.city;
  if (regionValue) clientData.region = regionValue;
  if (answers.timezone) clientData.timezone = answers.timezone;
  if (birthDate) clientData.birth_date = birthDate;
  if (age != null) clientData.age = age;
  if (genderValue) clientData.gender = genderValue;
  if (weightKg != null) clientData.current_weight = weightKg;
  if (targetWeight != null) clientData.target_weight = targetWeight;
  if (heightCm != null) clientData.height = heightCm;
  clientData.measurement_system = 'metric';
  if (foodAllergies !== null) clientData.food_allergies = foodAllergies;
  if (answers.food_limitations !== undefined) clientData.food_limitations = foodLimitations;
  if (answers.activity_level) clientData.activity_level = answers.activity_level;
  if (answers.goal) clientData.goal = normalizeGoalValue(answers.goal);
  if (answers.medical_conditions !== undefined) clientData.medical_conditions = answers.medical_conditions || null;
  if (answers.custom_answers && typeof answers.custom_answers === 'object') {
    clientData.custom_answers = answers.custom_answers;
  }
  const clientPreference = buildClientPreference(answers);
  if (clientPreference) {
    clientData.client_preference = clientPreference;
    if (answers.client_preference) {
      clientData.dietary_preferences = String(answers.client_preference).trim();
    }
  }

  const chatUserData = {
    language: answers.language || undefined,
    user_language: answers.language || undefined,
    city: answers.city || undefined,
    region: regionValue || undefined,
    timezone: answers.timezone || undefined,
    date_of_birth: birthDate || undefined,
    age: age != null ? age : undefined,
    gender: genderValue || undefined,
    weight_kg: weightKg,
    height_cm: heightCm,
    food_allergies: foodAllergies,
    food_limitations: foodLimitations,
    medical_conditions: answers.medical_conditions || null,
    Activity_level: answers.activity_level || undefined,
    goal: normalizeGoalValue(answers.goal) || undefined,
    first_meal_time: answers.first_meal_time || undefined,
    last_meal_time: answers.last_meal_time || undefined,
    number_of_meals: answers.number_of_meals ? parseInt(answers.number_of_meals, 10) : undefined,
    meal_plan_structure: mealPlanStructure
      ? sortMealPlanStructure(
          normalizeMealPlanStructureForDb(mealPlanStructure, dailyCalories || 0)
        )
      : undefined,
    daily_target_total_calories: dailyCalories || undefined,
    base_daily_total_calories: bmr != null ? Math.round(bmr) : undefined,
    macros: macros ? formatMacrosGramStrings(macros) : undefined,
    client_preference: clientPreference,
    phone_number: phone || undefined,
    whatsapp_number: phone || undefined,
    full_name: fullName || undefined,
    onboarding_done: Boolean(markOnboardingDone),
    updated_at: new Date().toISOString(),
  };

  if (answers.custom_answers && typeof answers.custom_answers === 'object') {
    chatUserData.custom_answers = answers.custom_answers;
  }
  if (answers.activity_description) {
    chatUserData.user_context = answers.activity_description;
  }

  // Strip undefined keys for cleaner updates
  Object.keys(chatUserData).forEach((k) => {
    if (chatUserData[k] === undefined) delete chatUserData[k];
  });

  return { clientData, chatUserData, phone, fullName };
}

function validateCommitAnswers(answers) {
  const required = ['first_name', 'last_name', 'language'];
  const missing = required.filter((f) => isEmpty(answers?.[f]));
  if (missing.length) {
    return { ok: false, error: `Missing required fields: ${missing.join(', ')}` };
  }
  return { ok: true };
}

async function saveDraft(userId, { draft, phase, stepIndex, email }, { clientDB, adminDB }) {
  const draftStr = JSON.stringify(draft && typeof draft === 'object' ? draft : {});
  if (Buffer.byteLength(draftStr, 'utf8') > MAX_DRAFT_BYTES) {
    const err = new Error('Draft payload too large');
    err.status = 413;
    throw err;
  }

  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB, email });
  const draftPayload = {
    ...(draft && typeof draft === 'object' ? draft : {}),
    stepIndex: typeof stepIndex === 'number' ? stepIndex : draft?.stepIndex,
    phase: phase && VALID_PHASES.has(phase) ? phase : draft?.phase,
    savedAt: new Date().toISOString(),
  };

  const { data, error } = await adminDB
    .from('chat_users')
    .update({
      onboarding_data: JSON.stringify(draftPayload),
      updated_at: new Date().toISOString(),
    })
    .eq('user_code', client.user_code)
    .select('user_code')
    .single();

  if (error) throw error;
  return { ok: true, userCode: data.user_code, savedAt: draftPayload.savedAt };
}

const STEP_FIELD_MAP = {
  language: { clientKeys: ['user_language'], chatKeys: ['language', 'user_language'] },
  name: { clientKeys: ['first_name', 'last_name', 'full_name'], chatKeys: ['full_name'] },
  phone: { clientKeys: ['phone'], chatKeys: ['phone_number', 'whatsapp_number'] },
  city: { clientKeys: ['city', 'region', 'timezone'], chatKeys: ['city', 'region', 'timezone'] },
  dob: { clientKeys: ['birth_date', 'age'], chatKeys: ['date_of_birth', 'age'] },
  gender: { clientKeys: ['gender'], chatKeys: ['gender'] },
  biometrics: { clientKeys: ['current_weight', 'height', 'target_weight'], chatKeys: ['weight_kg', 'height_cm'] },
  activity: { clientKeys: ['activity_level'], chatKeys: ['Activity_level', 'user_context'] },
  goal: { clientKeys: ['goal'], chatKeys: ['goal'] },
  dietary: { clientKeys: ['food_allergies', 'food_limitations'], chatKeys: ['food_allergies', 'food_limitations'] },
  preferences: { clientKeys: [], chatKeys: ['client_preference'] },
  eating_window: { clientKeys: [], chatKeys: ['first_meal_time', 'last_meal_time'] },
  calories: { clientKeys: [], chatKeys: ['daily_target_total_calories', 'macros', 'base_daily_total_calories'] },
  meals: { clientKeys: [], chatKeys: ['number_of_meals', 'meal_plan_structure'] },
  medical: { clientKeys: ['medical_conditions'], chatKeys: ['medical_conditions'] },
  // "Set up your coach": tone / focus / check-ins / about, flat in client_preference.
  coach_setup: { clientKeys: [], chatKeys: ['client_preference'] },
};

function pickPartialPayload(full, keys) {
  const out = {};
  (keys || []).forEach((k) => {
    if (full[k] !== undefined) out[k] = full[k];
  });
  return out;
}

async function mergeOnboardingDraft(userCode, { answers, stepIndex, phase, draft }, adminDB) {
  if (!adminDB || !userCode) return;

  let existing = {};
  try {
    const { data } = await adminDB
      .from('chat_users')
      .select('onboarding_data')
      .eq('user_code', userCode)
      .maybeSingle();
    if (data?.onboarding_data) {
      existing =
        typeof data.onboarding_data === 'string'
          ? JSON.parse(data.onboarding_data)
          : data.onboarding_data;
    }
  } catch (_) {
    /* ignore invalid json */
  }

  const mergedAnswers = {
    ...(existing.answers || {}),
    ...(draft?.answers && typeof draft.answers === 'object' ? draft.answers : {}),
    ...(answers && typeof answers === 'object' ? answers : {}),
  };

  const payload = {
    ...existing,
    ...(draft && typeof draft === 'object' ? draft : {}),
    answers: mergedAnswers,
    stepIndex: typeof stepIndex === 'number' ? stepIndex : existing.stepIndex,
    phase: phase && VALID_PHASES.has(phase) ? phase : existing.phase || 'questions',
    savedAt: new Date().toISOString(),
  };

  const draftStr = JSON.stringify(payload);
  if (Buffer.byteLength(draftStr, 'utf8') > MAX_DRAFT_BYTES) return;

  await adminDB
    .from('chat_users')
    .update({
      onboarding_data: draftStr,
      updated_at: new Date().toISOString(),
    })
    .eq('user_code', userCode);
}

async function saveStep(userId, { stepId, answers, stepIndex, phase, draft, email }, { clientDB, adminDB }) {
  if (!adminDB) {
    const err = new Error('Chat database not configured');
    err.status = 500;
    throw err;
  }
  if (!stepId) {
    const err = new Error('stepId is required');
    err.status = 400;
    throw err;
  }

  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB, email });
  const userCode = client.user_code;

  if (stepId === 'phone') {
    const localPhone = answers?.phone;
    const phoneCountryCode = answers?.phoneCountryCode || '+972';
    if (!isDigitsOnlyPhone(localPhone, phoneCountryCode)) {
      const err = new Error(phoneDigitValidationMessage(phoneCountryCode));
      err.status = 400;
      throw err;
    }
    const normalizedPhone = normalizePhone(localPhone, phoneCountryCode);
    if (await isPhoneTaken(normalizedPhone, userId, userCode, { clientDB, adminDB })) {
      const err = new Error('This phone number is already registered');
      err.status = 409;
      throw err;
    }
  }

  const { clientData, chatUserData } = mapAnswersToPayloads(answers || {});

  let clientKeys = [];
  let chatKeys = [];
  if (String(stepId).startsWith('custom_')) {
    clientKeys = ['custom_answers'];
    chatKeys = ['custom_answers'];
  } else {
    const map = STEP_FIELD_MAP[stepId];
    if (!map) {
      const err = new Error(`Unknown stepId: ${stepId}`);
      err.status = 400;
      throw err;
    }
    clientKeys = map.clientKeys;
    chatKeys = map.chatKeys;
  }

  const partialClient = {
    ...pickPartialPayload(clientData, clientKeys),
    onboarding_completed: false,
    updated_at: new Date().toISOString(),
  };
  if (stepId === 'biometrics') {
    partialClient.measurement_system = 'metric';
  }
  const partialChat = {
    ...pickPartialPayload(chatUserData, chatKeys),
    onboarding_done: false,
    updated_at: new Date().toISOString(),
  };

  const { data: beforeClient } = await clientDB
    .from('clients')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  const { error: clientErr } = await clientDB
    .from('clients')
    .update(partialClient)
    .eq('user_id', userId);
  if (clientErr) throw clientErr;

  const { data: existingChat } = await adminDB
    .from('chat_users')
    .select('id')
    .eq('user_code', userCode)
    .maybeSingle();

  let chatErr;
  if (existingChat?.id) {
    ({ error: chatErr } = await adminDB.from('chat_users').update(partialChat).eq('id', existingChat.id));
  } else {
    ({ error: chatErr } = await adminDB.from('chat_users').insert([{
      ...partialChat,
      user_code: userCode,
      email: email || client.email || null,
    }]));
  }

  if (chatErr) {
    console.error('saveStep: chat_users write failed, compensating', chatErr);
    if (beforeClient) {
      const { id: _id, ...restore } = beforeClient;
      await clientDB.from('clients').update({
        ...restore,
        updated_at: new Date().toISOString(),
      }).eq('user_id', userId);
    }
    const err = new Error('Failed to sync chat_users; save-step rolled back');
    err.status = 500;
    throw err;
  }

  await mergeOnboardingDraft(userCode, { answers, stepIndex, phase, draft }, adminDB);

  return { ok: true, userCode };
}

/**
 * The name step's answers can be missing at commit: a person who reconnected an existing account
 * mid-onboarding (phone claim, or a support fix) loses the in-progress answers of the empty account
 * they started on. Their login's clients row still has the name they typed, so use it.
 */
async function withSavedName(answers, userId, { clientDB }) {
  if (!isEmpty(answers?.first_name) && !isEmpty(answers?.last_name)) return answers;
  try {
    const { data } = await clientDB.from('clients').select('first_name, last_name').eq('user_id', userId).maybeSingle();
    if (!data) return answers;
    return {
      ...answers,
      first_name: isEmpty(answers?.first_name) ? data.first_name : answers.first_name,
      last_name: isEmpty(answers?.last_name) ? data.last_name : answers.last_name,
    };
  } catch (error) {
    console.warn('commit: could not read the saved name', error?.message || error);
    return answers;
  }
}

async function commitOnboarding(userId, body, { clientDB, adminDB }) {
  if (!adminDB) {
    const err = new Error('Chat database not configured');
    err.status = 500;
    throw err;
  }

  const answers = await withSavedName(body?.answers || body || {}, userId, { clientDB });
  const skipPayment = await resolveSkipPayment(userId, { clientDB });
  const validation = validateCommitAnswers(answers);
  if (!validation.ok) {
    const err = new Error(validation.error);
    err.status = 400;
    throw err;
  }

  const email = body?.email || null;
  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB, email });
  const userCode = client.user_code;
  if (!userCode) {
    const err = new Error('user_code could not be allocated');
    err.status = 500;
    throw err;
  }

  const { clientData, chatUserData } = mapAnswersToPayloads(answers, { markOnboardingDone: true });

  const { data: existingClient } = await clientDB
    .from('clients')
    .select('subscription_status')
    .eq('user_id', userId)
    .maybeSingle();
  const { data: existingChatStatus } = adminDB
    ? await adminDB.from('chat_users').select('subscription_status').eq('user_code', userCode).maybeSingle()
    : { data: null };

  const subscriptionStatus =
    existingChatStatus?.subscription_status || existingClient?.subscription_status || null;
  const alreadyEntitled = subscriptionStatus === 'active' || subscriptionStatus === 'trialing' || skipPayment;

  let phase = 'pwa';
  if (!alreadyEntitled) {
    clientData.subscription_status = 'pending_payment';
    chatUserData.subscription_status = 'pending_payment';
    phase = 'products';
    clientData.onboarding_completed = false;
    chatUserData.onboarding_done = false;
  } else {
    clientData.onboarding_completed = true;
    clientData.subscription_status = 'active';
    chatUserData.subscription_status = chatUserData.subscription_status || 'active';
    chatUserData.onboarding_done = true;
  }

  // Remove onboarding_draft and onboarding_phase since they don't exist on clients
  clientData.user_code = userCode;
  chatUserData.onboarding_data = '';

  const { data: beforeClient } = await clientDB
    .from('clients')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  const { data: updatedClient, error: clientErr } = await clientDB
    .from('clients')
    .update(clientData)
    .eq('user_id', userId)
    .select('user_code, onboarding_completed, subscription_status')
    .single();

  if (clientErr) throw clientErr;
  if (!updatedClient?.user_code) {
    const err = new Error('Commit failed: user_code missing after clients update');
    err.status = 500;
    throw err;
  }

  const { data: existingChat } = await adminDB
    .from('chat_users')
    .select('id')
    .eq('user_code', userCode)
    .maybeSingle();

  let chatErr;
  if (existingChat?.id) {
    ({ error: chatErr } = await adminDB.from('chat_users').update(chatUserData).eq('id', existingChat.id));
  } else {
    ({ error: chatErr } = await adminDB.from('chat_users').insert([{ ...chatUserData, user_code: userCode }]));
  }

  if (chatErr) {
    console.error('commitOnboarding: chat_users write failed, compensating', chatErr);
    if (beforeClient) {
      const { id: _id, ...restore } = beforeClient;
      await clientDB.from('clients').update({
        ...restore,
        updated_at: new Date().toISOString(),
      }).eq('user_id', userId);
    }
    const err = new Error('Failed to sync chat_users; commit rolled back');
    err.status = 500;
    throw err;
  }

  if (alreadyEntitled) {
    setImmediate(() => {
      createAndSaveOnboardingMealPlanForUser(userId, userCode, { clientDB, adminDB }).catch((e) => {
        console.warn('⚠️ Async onboarding meal plan failed:', e?.message || e);
      });
    });
  }

  return {
    userCode,
    phase,
    mealPlanQueued: Boolean(alreadyEntitled),
    completed: Boolean(alreadyEntitled),
    subscriptionStatus: alreadyEntitled ? 'active' : 'pending_payment',
  };
}

async function getStatus(userId, { clientDB, adminDB, companyId: hintedCompanyId } = {}) {
  const { data: client, error } = await clientDB
    .from('clients')
    .select(
      'first_name, last_name, phone, user_language, region, city, timezone, birth_date, gender, height, current_weight, target_weight, goal, measurement_system, medical_conditions, activity_level, food_allergies, food_limitations, onboarding_completed, user_code, subscription_status, subscription_type, subscription_expires_at, email'
    )
    .eq('user_id', userId)
    .maybeSingle();

  if (error && error.code !== 'PGRST116') throw error;

  if (!client) {
    return {
      completed: false,
      phase: 'welcome',
      userCode: null,
      subscriptionStatus: null,
      subscriptionType: null,
      draft: null,
      mealPlanReady: false,
      resumeStepHint: 0,
      companyId: null,
      companyName: null,
      companyConfig: null,
    };
  }

  let chatUser = null;
  let onboardingDraft = null;
  if (adminDB && client.user_code) {
    const { data } = await adminDB
      .from('chat_users')
      .select('subscription_status, subscription_type, first_meal_time, last_meal_time, macros, daily_target_total_calories, nursing_status, user_context, "Activity_level", onboarding_data')
      .eq('user_code', client.user_code)
      .maybeSingle();
    chatUser = data;

    if (data?.onboarding_data) {
      try {
        onboardingDraft = JSON.parse(data.onboarding_data);
      } catch (e) {
        // ignore invalid json
      }
    }
  }

  let mealPlanReady = false;
  if (client.user_code) {
    const { data: plans } = await clientDB
      .from('client_meal_plans')
      .select('id')
      .eq('user_code', client.user_code)
      .eq('active', true)
      .limit(1);
    mealPlanReady = Array.isArray(plans) && plans.length > 0;
  }

  let subscriptionStatus = chatUser?.subscription_status || client.subscription_status || null;
  const subscriptionType = chatUser?.subscription_type || client.subscription_type || null;

  // No-card free month: end it here as soon as the date passes, without waiting for the sweep.
  const freeMonth = freeMonthState({
    subscription_type: subscriptionType,
    subscription_status: subscriptionStatus,
    subscription_expires_at: client.subscription_expires_at,
  });
  if (freeMonth?.expired && subscriptionStatus !== TRIAL_EXPIRED_STATUS) {
    await expireFreeMonthForUser({ userId, userCode: client.user_code }, { clientDB, adminDB });
    subscriptionStatus = TRIAL_EXPIRED_STATUS;
  }

  const entitled = subscriptionStatus === 'active' || subscriptionStatus === 'trialing';

  let phase = 'questions';
  if (client.onboarding_completed || entitled) phase = 'done';
  else if (subscriptionStatus === 'pending_payment') {
    const commerce = onboardingDraft?.commerce;
    if (onboardingDraft?.phase === 'payment') phase = 'payment';
    else if (commerce?.appliedPromo?.valid && commerce.appliedPromo.type !== 'bypass') phase = 'payment';
    else if (commerce?.appliedPromo?.valid) phase = 'promo';
    else if (Array.isArray(commerce?.selectedProductIds) && commerce.selectedProductIds.length) phase = 'promo';
    else phase = 'products';
  } else if (onboardingDraft?.phase && VALID_PHASES.has(onboardingDraft.phase)) {
    phase = onboardingDraft.phase;
  } else if (
    onboardingDraft &&
    ((onboardingDraft.answers && Object.keys(onboardingDraft.answers).length > 0) ||
      typeof onboardingDraft.stepIndex === 'number')
  ) {
    phase = 'questions';
  }

  let resumeStepHint = 0;
  if (client.first_name) resumeStepHint = 1;
  if (resumeStepHint >= 1 && client.region && client.birth_date) resumeStepHint = 2;
  if (resumeStepHint >= 2 && client.height != null && client.current_weight != null && client.goal) resumeStepHint = 3;
  if (resumeStepHint >= 3 && chatUser?.user_context) resumeStepHint = 4;
  if (resumeStepHint >= 4 && (client.activity_level || chatUser?.Activity_level)) resumeStepHint = 5;
  if (resumeStepHint >= 5 && (chatUser?.daily_target_total_calories != null || onboardingDraft?.answers?.daily_calories != null)) {
    resumeStepHint = 6;
  }

  let company = null;
  if (adminDB && userId) {
    company = await resolveUserCompany(userId, { clientDB, adminDB });
    if (!company && hintedCompanyId) {
      const rows = await fetchCompanies({ adminDB, clientDB, companyId: hintedCompanyId });
      const row = rows[0];
      if (row) {
        company = {
          companyId: row.id,
          companyName: row.name,
          companyConfig: parseCompanyConfig(row.config),
        };
      }
    }
  }


  return {
    completed: client.onboarding_completed === true || subscriptionStatus === 'active' || subscriptionStatus === 'trialing',
    phase,
    userCode: client.user_code || null,
    subscriptionStatus,
    subscriptionType,
    subscriptionExpiresAt: client.subscription_expires_at || null,
    freeMonth: freeMonth
      ? {
        ...freeMonth,
        progress: await loadFreeMonthProgress({ clientDB, adminDB, userId, userCode: client.user_code }),
      }
      : null,
    draft: onboardingDraft,
    mealPlanReady,
    resumeStepHint,
    companyId: company?.companyId || null,
    companyName: company?.companyName || null,
    companyConfig: company?.companyConfig || null,
    clientSummary: {
      first_name: client.first_name,
      last_name: client.last_name,
      language: client.user_language,
      email: client.email,
      goal: client.goal || null,
      dailyCalories: chatUser?.daily_target_total_calories ?? null,
    },
  };
}

async function redeemAccessCode(userId, { code }, { clientDB, adminDB }) {
  if (!code || typeof code !== 'string') {
    const err = new Error('Code is required');
    err.status = 400;
    throw err;
  }
  if (!adminDB) {
    const err = new Error('Chat database not configured');
    err.status = 500;
    throw err;
  }

  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB });
  const userCode = client.user_code;
  if (!userCode) {
    const err = new Error('user_code is missing');
    err.status = 500;
    throw err;
  }

  const normalizedCode = code.trim().toUpperCase();
  const nowIso = new Date().toISOString();
  const { data: accessCode, error: codeError } = await adminDB
    .from('onboarding_access_codes')
    .select('*')
    .eq('code', normalizedCode)
    .eq('is_active', true)
    .maybeSingle();

  if (codeError) throw codeError;
  if (!accessCode) {
    const err = new Error('Code is invalid or unavailable');
    err.status = 404;
    throw err;
  }

  const now = new Date(nowIso);
  if (accessCode.valid_from && new Date(accessCode.valid_from) > now) {
    const err = new Error('Code is not active yet');
    err.status = 400;
    throw err;
  }
  if (accessCode.valid_until && new Date(accessCode.valid_until) < now) {
    const err = new Error('Code has expired');
    err.status = 400;
    throw err;
  }

  const usedCount = Number(accessCode.used_count || 0);
  const maxUses = accessCode.max_uses == null ? null : Number(accessCode.max_uses);
  if (maxUses != null && usedCount >= maxUses) {
    const err = new Error('Code usage limit reached');
    err.status = 400;
    throw err;
  }

  const { data: chatUser } = await adminDB.from('chat_users').select('id').eq('user_code', userCode).maybeSingle();
  const codeUpdates = {
    used_count: usedCount + 1,
    last_used_at: nowIso,
    updated_at: nowIso,
  };
  if (chatUser?.id) codeUpdates.last_used_by_user_id = chatUser.id;

  // Optimistic lock: only burn if used_count still matches (and under max)
  let burnQuery = adminDB
    .from('onboarding_access_codes')
    .update(codeUpdates)
    .eq('id', accessCode.id)
    .eq('used_count', usedCount)
    .eq('is_active', true);
  if (maxUses != null) {
    burnQuery = burnQuery.lt('used_count', maxUses);
  }
  const { data: burnedRows, error: updateCodeErr } = await burnQuery.select('id');
  if (updateCodeErr) throw updateCodeErr;
  if (!burnedRows || burnedRows.length === 0) {
    const err = new Error('Code usage limit reached');
    err.status = 409;
    throw err;
  }

  const expires = new Date();
  expires.setMonth(expires.getMonth() + 1);
  const expiresIso = expires.toISOString();

  const entitlement = {
    subscription_type: 'free_tier',
    subscription_status: 'active',
    subscription_expires_at: expiresIso,
    updated_at: nowIso,
  };

  const { error: clientUpErr } = await clientDB
    .from('clients')
    .update({
      ...entitlement,
      onboarding_completed: true,
    })
    .eq('user_id', userId);

  if (clientUpErr) {
    await adminDB
      .from('onboarding_access_codes')
      .update({ used_count: usedCount, updated_at: nowIso })
      .eq('id', accessCode.id)
      .eq('used_count', usedCount + 1);
    throw clientUpErr;
  }

  let chatWriteErr = null;
  if (chatUser?.id) {
    ({ error: chatWriteErr } = await adminDB.from('chat_users').update(entitlement).eq('id', chatUser.id));
  } else {
    ({ error: chatWriteErr } = await adminDB.from('chat_users').insert([{ user_code: userCode, ...entitlement }]));
  }

  if (chatWriteErr) {
    console.error('redeemAccessCode: chat_users write failed after burn', chatWriteErr);
    // Keep entitlement on clients; do not unburn — prefer limiting reuse over losing paid access
  }

  setImmediate(() => {
    createAndSaveOnboardingMealPlanForUser(userId, userCode, { clientDB, adminDB }).catch((e) => {
      console.warn('⚠️ Async onboarding meal plan failed:', e?.message || e);
    });
  });

  return getStatus(userId, { clientDB, adminDB });
}

/**
 * Mark onboarding complete without collecting answers (development opt-out).
 */
async function optOutOnboarding(userId, { clientDB, adminDB, email } = {}) {
  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB, email });
  const nowIso = new Date().toISOString();

  const { error: clientErr } = await clientDB
    .from('clients')
    .update({
      onboarding_completed: true,
      updated_at: nowIso,
    })
    .eq('user_id', userId);

  if (clientErr) throw clientErr;

  if (adminDB && client?.user_code) {
    const { error: chatErr } = await adminDB
      .from('chat_users')
      .update({
        onboarding_done: true,
        onboarding_data: '',
        updated_at: nowIso,
      })
      .eq('user_code', client.user_code);

    if (chatErr) console.warn('optOutOnboarding: chat_users update failed', chatErr);
  }

  return getStatus(userId, { clientDB, adminDB });
}

/**
 * Mark onboarding complete after paid Stripe subscription (webhook source of truth).
 */
// Payments come in twice (the webhook and the page they return to): one meal plan each, not two.
const buildingPlanFor = new Set();

async function completeOnboardingAfterPaidSubscription(userId, { clientDB, adminDB }) {
  if (!userId) return;

  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB });
  const userCode = client.user_code;
  const nowIso = new Date().toISOString();

  const { error: clientErr } = await clientDB
    .from('clients')
    .update({
      onboarding_completed: true,
      updated_at: nowIso,
    })
    .eq('user_id', userId);

  if (clientErr) throw clientErr;

  if (adminDB && userCode) {
    const { error: chatErr } = await adminDB
      .from('chat_users')
      .update({
        onboarding_done: true,
        onboarding_data: '',
        updated_at: nowIso,
      })
      .eq('user_code', userCode);

    if (chatErr) throw chatErr;
  }

  if (buildingPlanFor.has(userId)) return;
  buildingPlanFor.add(userId);
  setImmediate(() => {
    createAndSaveOnboardingMealPlanForUser(userId, userCode, { clientDB, adminDB })
      .catch((e) => {
        console.warn('⚠️ Async onboarding meal plan failed:', e?.message || e);
      })
      .finally(() => buildingPlanFor.delete(userId));
  });
}

function parseCompanyConfig(config) {
  if (!config) return {};
  if (typeof config === 'string') {
    try {
      return JSON.parse(config);
    } catch {
      return {};
    }
  }
  return config;
}

function extractRawCustomProducts(companyConfig) {
  const config = parseCompanyConfig(companyConfig);
  const pricing = config?.pricing;
  if (!pricing || typeof pricing !== 'object') return [];

  const candidateLists = [
    pricing.customProducts,
    pricing.products,
    pricing.plans,
    pricing.custom_plans,
  ].filter(Array.isArray);

  return candidateLists.flat();
}

function isPromoEntryActive(entry) {
  return entry?.active !== false;
}

async function fetchCompanies({ adminDB, clientDB, companyId }) {
  const sources = [adminDB, clientDB].filter(Boolean);
  const byId = new Map();
  for (const db of sources) {
    let query = db.from('companies').select('id, name, config');
    if (companyId) query = query.eq('id', companyId);
    const { data, error } = await query;
    if (!error && Array.isArray(data)) {
      data.forEach((row) => byId.set(row.id, row));
    } else if (error && error.code !== 'PGRST116' && error.code !== '42P01') {
      console.warn('fetchCompanies:', error.message);
    }
  }
  return [...byId.values()];
}

async function assignClientToCompanyManager(userId, companyId, { clientDB, adminDB }) {
  if (!adminDB || !companyId) return;
  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB });
  if (!client?.user_code) return;
  const { data: manager } = await adminDB
    .from('profiles')
    .select('id')
    .eq('company_id', companyId)
    .eq('role', 'company_manager')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!manager?.id) return;
  await adminDB.from('chat_users').update({ provider_id: manager.id, updated_at: new Date().toISOString() }).eq('user_code', client.user_code);
}

async function resolveUserCompany(userId, { clientDB, adminDB }) {
  if (!adminDB || !userId) {
    return null;
  }

  const { data: client } = await clientDB
    .from('clients')
    .select('user_code')
    .eq('user_id', userId)
    .maybeSingle();
  if (!client?.user_code) {
    return null;
  }

  const { data: chatUser } = await adminDB
    .from('chat_users')
    .select('provider_id')
    .eq('user_code', client.user_code)
    .maybeSingle();
  if (!chatUser?.provider_id) {
    return null;
  }

  const { data: provider } = await adminDB
    .from('profiles')
    .select('company_id')
    .eq('id', chatUser.provider_id)
    .maybeSingle();
  if (!provider?.company_id) {
    return null;
  }

  const rows = await fetchCompanies({ adminDB, clientDB, companyId: provider.company_id });
  const company = rows[0];
  if (!company) {
    return null;
  }

  // The client's own dietitian adds questions and may replace the company's pricing.
  const dietitian = await loadDietitian(chatUser.provider_id, { adminDB });
  // A preset "free month" is a card trial when the paywall switch asks for a card first.
  const cardRequired = dietitian?.preset ? await isCardRequired(clientDB) : false;
  const companyConfig = applyDietitianOverrides(parseCompanyConfig(company.config), dietitian, { cardRequired });

  return {
    companyId: company.id,
    companyName: company.name,
    companyConfig,
    providerId: chatUser.provider_id,
    dietitian,
  };
}

async function initCommerceSession(userId, { email, companyId: hintedCompanyId }, { clientDB, adminDB }) {
  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB, email });
  let company = await resolveUserCompany(userId, { clientDB, adminDB });

  if (!company && hintedCompanyId) {
    const rows = await fetchCompanies({ adminDB, clientDB, companyId: hintedCompanyId });
    const row = rows[0];
    if (row) {
      company = {
        companyId: row.id,
        companyName: row.name,
        companyConfig: parseCompanyConfig(row.config),
      };
    }
  }

  const companyConfig = company?.companyConfig || null;
  const customProducts = extractRawCustomProducts(companyConfig);


  return {
    userCode: client.user_code,
    companyId: company?.companyId || null,
    companyName: company?.companyName || null,
    companyConfig,
    customProducts,
  };
}

async function validateCompanyPromo(userId, { code, companyId, productIds = [] }, { clientDB, adminDB }) {
  if (!code || typeof code !== 'string') {
    return { valid: false, error: 'Code is required' };
  }
  if (!adminDB && !clientDB) {
    const err = new Error('Company database not configured');
    err.status = 500;
    throw err;
  }

  const normalized = code.trim().toUpperCase();
  const companies = await fetchCompanies({ adminDB, clientDB, companyId });
  const selectedIds = Array.isArray(productIds) ? productIds.map(String) : [];

  for (const company of companies) {
    const config = parseCompanyConfig(company.config);
    const pricing = config?.pricing || {};

    const bypass = findBypassCode(company, config, normalized, selectedIds);
    if (bypass) return bypass;

    const promo = (pricing.promoCodes || []).find(
      (entry) =>
        isPromoEntryActive(entry) &&
        String(entry.promoCodeText || entry.code || '').toUpperCase() === normalized
    );
    if (promo) {
      const promoProductIds = Array.isArray(promo.productIds) ? promo.productIds.map(String) : [];
      if (promoProductIds.length && selectedIds.length && !selectedIds.some((id) => promoProductIds.includes(id))) {
        return { valid: false, error: 'Code does not apply to selected products' };
      }
      return {
        valid: true,
        type: 'discount',
        code: normalized,
        percentageOff: Number(promo.percentageOff) || 0,
        productIds: promoProductIds,
        stripePromotionCodeId: promo.stripePromotionCodeId || null,
        companyId: company.id,
        companyName: company.name,
        companyConfig: config,
      };
    }
  }

  // The user's own company (e.g. their dietitian's) may not be the one that issued a free
  // code such as BETTERFREE. Free codes are unique strings, so look them up in every other
  // company too; applying one moves the user to the issuing company, as it always has.
  // Discount codes stay limited to the user's company: they are tied to its products.
  if (companyId) {
    const others = (await fetchCompanies({ adminDB, clientDB })).filter((c) => c.id !== companyId);
    for (const company of others) {
      const bypass = findBypassCode(company, parseCompanyConfig(company.config), normalized, selectedIds);
      if (bypass) return bypass;
    }
  }

  return { valid: false, error: 'Code is invalid or unavailable' };
}

// How long a free (bypass) code gives free access. Set per code on the dietitian site
// (1-12 months); codes made before that setting give 1 month, as they always have.
const MAX_FREE_MONTHS = 12;
function bypassFreeMonths(entry) {
  const months = Number(entry?.freeMonths);
  return Number.isInteger(months) && months >= 1 && months <= MAX_FREE_MONTHS ? months : 1;
}

/** The company's active, unexpired free (bypass) code matching `normalized`, as a validation result. */
function findBypassCode(company, config, normalized, selectedIds) {
  const entry = (config?.pricing?.bypassCodes || []).find(
    (e) => isPromoEntryActive(e) && String(e.code || '').toUpperCase() === normalized
  );
  if (!entry) return null;
  if (entry.expiresAt && new Date(entry.expiresAt) < new Date()) return null;
  return {
    valid: true,
    type: 'bypass',
    freeMonths: bypassFreeMonths(entry),
    code: normalized,
    companyId: company.id,
    companyName: company.name,
    companyConfig: config,
    productIds: selectedIds,
  };
}

async function applyBypassPromo(userId, { code, companyId, productIds = [] }, { clientDB, adminDB, email }) {
  const validation = await validateCompanyPromo(userId, { code, companyId, productIds }, { clientDB, adminDB });
  if (!validation.valid || validation.type !== 'bypass') {
    const err = new Error(validation.error || 'Bypass code is invalid');
    err.status = 400;
    throw err;
  }

  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB, email });
  const userCode = client.user_code;
  if (!userCode) {
    const err = new Error('user_code is missing');
    err.status = 500;
    throw err;
  }

  const nowIso = new Date().toISOString();
  const expires = new Date();
  expires.setMonth(expires.getMonth() + (validation.freeMonths || 1));
  const entitlement = {
    subscription_type: 'free_tier',
    subscription_status: 'active',
    subscription_expires_at: expires.toISOString(),
    updated_at: nowIso,
  };

  await clientDB.from('clients').update({ ...entitlement, onboarding_completed: false }).eq('user_id', userId);

  const { data: chatUser } = await adminDB.from('chat_users').select('id').eq('user_code', userCode).maybeSingle();
  if (chatUser?.id) {
    await adminDB.from('chat_users').update(entitlement).eq('id', chatUser.id);
  } else {
    await adminDB.from('chat_users').insert([{ user_code: userCode, ...entitlement }]);
  }

  if (validation.companyId) {
    await assignClientToCompanyManager(userId, validation.companyId, { clientDB, adminDB });
  }

  // Who used which code, for the per-code usage report on the dietitian site (never throws).
  await recordCodeUse(
    {
      userId,
      userCode,
      code: validation.code,
      codeType: 'free',
      companyId: validation.companyId,
      freeMonths: validation.freeMonths,
    },
    adminDB
  );

  setImmediate(() => {
    createAndSaveOnboardingMealPlanForUser(userId, userCode, { clientDB, adminDB }).catch((e) => {
      console.warn('⚠️ Async onboarding meal plan failed:', e?.message || e);
    });
  });

  return getStatus(userId, { clientDB, adminDB });
}

function getPaywallFlow(userId, { clientDB, adminDB }) {
  return getUserPaywallFlow(userId, { clientDB, adminDB, resolveUserCompany });
}

/**
 * Start the no-card free month. Only while the switch is on free_month and the user
 * did not come through a company link, and only once per user: calling it again returns the status without extending it.
 */
async function grantFreeMonth(userId, { clientDB, adminDB }) {
  const flow = await getPaywallFlow(userId, { clientDB, adminDB });
  if (flow.flow !== FREE_MONTH_FLOW) {
    const err = new Error('Free month is not offered for this account');
    err.status = 403;
    throw err;
  }

  const client = await ensureClientAndChatUser(userId, { clientDB, adminDB });
  const userCode = client.user_code;
  if (!userCode) {
    const err = new Error('user_code is missing');
    err.status = 500;
    throw err;
  }

  // Paid on the website while this screen was still open: the free month must not replace the plan.
  const { data: paid, error: paidErr } = await clientDB
    .from('stripe_subscriptions')
    .select('stripe_subscription_id')
    .eq('user_id', userId)
    .in('status', ['trialing', 'active'])
    .limit(1);
  if (paidErr) throw paidErr;
  if (paid?.length) return getStatus(userId, { clientDB, adminDB });

  const now = new Date();
  // Claim the free month atomically so two quick taps cannot start it twice.
  const { data: claimed, error: claimErr } = await clientDB
    .from('clients')
    .update({ app_trial_started_at: now.toISOString() })
    .eq('user_id', userId)
    .is('app_trial_started_at', null)
    .select('user_id');
  if (claimErr) throw claimErr;
  if (!claimed || claimed.length === 0) {
    return getStatus(userId, { clientDB, adminDB });
  }

  const entitlement = freeMonthEntitlement(flow.trialDays, now);
  await clientDB.from('clients').update({ ...entitlement, onboarding_completed: false }).eq('user_id', userId);

  const { data: chatUser } = await adminDB.from('chat_users').select('id').eq('user_code', userCode).maybeSingle();
  if (chatUser?.id) {
    await adminDB.from('chat_users').update(entitlement).eq('id', chatUser.id);
  } else {
    await adminDB.from('chat_users').insert([{ user_code: userCode, ...entitlement }]);
  }

  // Same as after a paid checkout: finish onboarding, build the meal plan, say hello on WhatsApp.
  await completeOnboardingAfterPaidSubscription(userId, { clientDB, adminDB });
  setImmediate(() => {
    const { sendWhatsAppWelcomeByUserId } = require('../../services/whatsapp.service');
    sendWhatsAppWelcomeByUserId(userId, clientDB)
      .then((r) => { if (!r?.success) console.warn('📱 WhatsApp welcome (free month) skipped or failed:', r?.message); })
      .catch((e) => console.warn('📱 WhatsApp welcome (free month) error:', e?.message || e));
  });

  return getStatus(userId, { clientDB, adminDB });
}

module.exports = {
  VALID_PHASES,
  STEP_FIELD_MAP,
  buildClientPreference,
  saveDraft,
  saveStep,
  commitOnboarding,
  withSavedName,
  getStatus,
  redeemAccessCode,
  optOutOnboarding,
  completeOnboardingAfterPaidSubscription,
  ensureClientAndChatUser,
  mapAnswersToPayloads,
  generateUniqueUserCode,
  initCommerceSession,
  validateCompanyPromo,
  applyBypassPromo,
  grantFreeMonth,
  getPaywallFlow,
  resolveUserCompany,
};
