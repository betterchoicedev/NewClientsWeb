// "This phone number is already registered" must not be a dead end.
//
// Someone who used BetterChoice on WhatsApp has an account that holds their number but has no
// login. When they later sign up in the app, the phone step refuses the number. Here they
// prove the number is theirs and their login is connected to the account they already have,
// with its history, its coach and its WhatsApp chat.
//
// The proof: the app opens WhatsApp with a short code already typed, addressed to our own
// number. The person presses send. The AI server sees which number the message came from and
// marks the claim verified (table phone_claims on the Chat DB, server/sql/phone_claims.sql).
// Nothing is sent to the person and they type nothing.
//
// Off until PHONE_CLAIM_WHATSAPP_NUMBER is set (our WhatsApp number, "+9725..."). The app then
// offers "ask the team" instead, which posts a notice to Slack.

const crypto = require('crypto');
const { plain, sendTeamNotice } = require('./team-notice');

const TABLE = 'phone_claims';
const CODE_PREFIX = 'BC-';
// No I, O, 0 or 1: nobody has to read the code, but it should survive being read aloud.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const CLAIM_TTL_MS = 10 * 60 * 1000;
// How long a verified claim stays usable. The app finishes within seconds; this covers a
// phone that was put down in between.
const COMPLETE_WITHIN_MS = 30 * 60 * 1000;
const MAX_CLAIMS_PER_HOUR = 5;
const MAX_HELP_PER_HOUR = 2;
const PHONE_RE = /^\+[1-9]\d{7,14}$/;
const ENTITLED = new Set(['active', 'trialing']);

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

const digits = (value) => String(value ?? '').replace(/\D/g, '');
const langOf = (value) => (String(value || '').toLowerCase().startsWith('he') ? 'he' : 'en');

/** Our WhatsApp number as digits, or null when the WhatsApp proof is switched off. */
function claimNumber(env = process.env) {
  const raw = String(env.PHONE_CLAIM_WHATSAPP_NUMBER || '').replace(/[\s\-()]/g, '');
  return PHONE_RE.test(raw) ? raw.slice(1) : null;
}

/** Eight characters from the alphabet. 256 is a multiple of 32, so every character is as likely. */
function newCode(randomBytes = crypto.randomBytes) {
  const bytes = randomBytes(CODE_LENGTH);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return code;
}

/** sha256 of the bare code in upper case. The AI server hashes the same way. */
function hashCode(code) {
  const bare = String(code || '').trim().toUpperCase().replace(/^BC-?/, '');
  return crypto.createHash('sha256').update(bare).digest('hex');
}

/** The sentence the person sends. It says what they are doing, so nobody sends it by mistake. */
function claimMessage(code, lang) {
  const tag = `${CODE_PREFIX}${code}`;
  return langOf(lang) === 'he'
    ? `חיבור מספר הוואטסאפ הזה לחשבון שלי באפליקציית BetterChoice. קוד: ${tag}`
    : `Connect this WhatsApp number to my BetterChoice app account. Code: ${tag}`;
}

function claimLink(number, code, lang) {
  return `https://wa.me/${number}?text=${encodeURIComponent(claimMessage(code, lang))}`;
}

/** "dana.levi@gmail.com" -> "d•••@gmail.com". Null when there is no usable address. */
function maskEmail(email) {
  const match = /^([^@\s])[^@\s]*@([^@\s]+\.[^@\s]+)$/.exec(String(email || '').trim());
  return match ? `${match[1]}•••@${match[2]}` : null;
}

/** "+972501234567" -> "+972•••••4567". For notices to the team. */
function maskPhone(phone) {
  const value = String(phone || '');
  return value.length > 8 ? `${value.slice(0, 4)}•••••${value.slice(-4)}` : '•••';
}

async function rowsOf(query) {
  const { data, error } = await query;
  if (error) throw error;
  return Array.isArray(data) ? data : data ? [data] : [];
}

/** How many rows match, or null when the count could not be read. */
async function countOf(query) {
  try {
    const { count, error } = await query;
    return error || typeof count !== 'number' ? null : count;
  } catch {
    return null;
  }
}

/**
 * Who holds this number, other than the person asking.
 *   { taken: false }
 *   { taken: true, ambiguous: true }                       more than one account holds it
 *   { taken: true, owner: { userCode, loginUserId, chatUser } }
 * `loginUserId` is null for an account nobody can sign in to (WhatsApp only).
 */
async function findPhoneOwner(phone, { userId, userCode } = {}, { clientDB, adminDB }) {
  const logins = (await rowsOf(clientDB.from('clients').select('user_id, user_code').eq('phone', phone).limit(5)))
    .filter((row) => row.user_id && row.user_id !== userId);

  let chatUsers = [];
  if (adminDB) {
    const columns = 'id, user_code, provider_id, email, onboarding_done, onboarding_data';
    const byWhatsapp = await rowsOf(adminDB.from('chat_users').select(columns).eq('whatsapp_number', phone).limit(5));
    const byPhone = await rowsOf(adminDB.from('chat_users').select(columns).eq('phone_number', phone).limit(5));
    const seen = new Set();
    chatUsers = [...byWhatsapp, ...byPhone].filter((row) => {
      if (!row.user_code || row.user_code === userCode || seen.has(row.user_code)) return false;
      seen.add(row.user_code);
      return true;
    });
  }

  const codes = new Set([...logins.map((row) => row.user_code), ...chatUsers.map((row) => row.user_code)].filter(Boolean));
  if (!logins.length && !chatUsers.length) return { taken: false };
  if (codes.size > 1 || logins.length > 1) return { taken: true, ambiguous: true };

  const ownerCode = [...codes][0] || null;
  let loginUserId = logins[0]?.user_id || null;
  if (!loginUserId && ownerCode) {
    // The number may be saved only on the chat side while the account still has a login.
    const byCode = await rowsOf(clientDB.from('clients').select('user_id').eq('user_code', ownerCode).limit(2));
    loginUserId = byCode.find((row) => row.user_id && row.user_id !== userId)?.user_id || null;
  }
  return { taken: true, owner: { userCode: ownerCode, loginUserId, chatUser: chatUsers[0] || null } };
}

async function latestClaim(userId, { adminDB }) {
  const rows = await rowsOf(
    adminDB.from(TABLE).select('*').eq('auth_user_id', userId).order('created_at', { ascending: false }).limit(1)
  );
  return rows[0] || null;
}

async function setClaim(id, patch, { adminDB }) {
  const { error } = await adminDB.from(TABLE).update(patch).eq('id', id);
  if (error) throw error;
}

/**
 * Start a claim for a number that another account holds. Answers with the WhatsApp link to
 * open. An earlier claim that is still waiting is cancelled: one live code per login.
 */
async function startClaim(
  { userId, userCode, phone, lang, now = new Date(), env = process.env, randomBytes },
  { clientDB, adminDB }
) {
  const number = claimNumber(env);
  if (!number || !adminDB) throw fail(503, 'CLAIM_OFF', 'Confirming a number on WhatsApp is not available right now');
  if (!userId) throw fail(401, 'NO_USER', 'Authorization required');
  if (!PHONE_RE.test(String(phone || ''))) throw fail(400, 'BAD_PHONE', 'A full phone number is required');

  const found = await findPhoneOwner(phone, { userId, userCode }, { clientDB, adminDB });
  if (!found.taken) throw fail(409, 'NOT_TAKEN', 'This phone number is free to use');

  const since = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  const recent = await rowsOf(adminDB.from(TABLE).select('id').eq('auth_user_id', userId).gte('created_at', since).limit(50));
  if (recent.length >= MAX_CLAIMS_PER_HOUR) throw fail(429, 'TOO_MANY', 'Too many tries. Please try again in an hour.');

  const { error: cancelError } = await adminDB
    .from(TABLE).update({ status: 'cancelled' }).eq('auth_user_id', userId).eq('status', 'pending');
  if (cancelError) throw cancelError;

  const code = newCode(randomBytes);
  const language = langOf(lang);
  const expiresAt = new Date(now.getTime() + CLAIM_TTL_MS).toISOString();
  const { error } = await adminDB.from(TABLE).insert([{
    auth_user_id: userId,
    claimant_user_code: userCode || null,
    phone,
    code_hash: hashCode(code),
    lang: language,
    status: 'pending',
    created_at: now.toISOString(),
    expires_at: expiresAt,
  }]);
  if (error) throw error;

  return { link: claimLink(number, code, language), message: claimMessage(code, language), expiresAt };
}

/** Where the person's latest claim stands: none | pending | verified | completed | expired | cancelled. */
async function claimStatus({ userId, now = new Date() }, { adminDB }) {
  if (!adminDB || !userId) return { status: 'none' };
  const claim = await latestClaim(userId, { adminDB });
  if (!claim) return { status: 'none' };
  if (claim.status === 'pending' && new Date(claim.expires_at).getTime() <= now.getTime()) {
    await setClaim(claim.id, { status: 'expired' }, { adminDB });
    return { status: 'expired' };
  }
  return {
    status: claim.status,
    outcome: claim.outcome || null,
    expiresAt: claim.expires_at,
    wrongNumber: Number(claim.wrong_number_tries) > 0,
  };
}

/** How the account that holds the number signs in: { method, email } with the address masked. */
async function loginHint(loginUserId, { clientDB }) {
  try {
    const { data, error } = await clientDB.auth.admin.getUserById(loginUserId);
    const user = data?.user;
    if (error || !user) return { method: null, email: null };
    const provider = String(user.app_metadata?.provider || '').toLowerCase();
    const method = ['google', 'apple', 'email'].includes(provider) ? provider : null;
    // An Apple "hide my email" address means nothing to the person, so it is left out.
    const email = /privaterelay\.appleid\.com$/i.test(user.email || '') ? null : maskEmail(user.email);
    return { method, email };
  } catch {
    return { method: null, email: null };
  }
}

/**
 * True when the account the login just started holds nothing worth keeping: sign-up is not
 * finished, nothing was logged and nothing was paid. Anything unclear counts as "not fresh",
 * and a person, not this code, decides what to do with two real accounts.
 */
async function isFreshAccount({ userId, userCode }, { clientDB, adminDB }) {
  try {
    const client = (await rowsOf(
      clientDB.from('clients').select('user_code, onboarding_completed, subscription_status').eq('user_id', userId).limit(1)
    ))[0];
    if (!client || client.user_code !== userCode) return false;
    if (client.onboarding_completed === true || ENTITLED.has(client.subscription_status)) return false;

    const chat = (await rowsOf(
      adminDB.from('chat_users').select('id, onboarding_done, subscription_status').eq('user_code', userCode).limit(1)
    ))[0];
    if (chat && (chat.onboarding_done === true || ENTITLED.has(chat.subscription_status))) return false;

    const head = { count: 'exact', head: true };
    const counts = [
      countOf(clientDB.from('client_meal_plans').select('*', head).eq('user_code', userCode)),
      countOf(clientDB.from('stripe_subscriptions').select('*', head).eq('user_id', userId)),
      countOf(clientDB.from('user_subscriptions').select('*', head).eq('user_id', userId)),
      countOf(adminDB.from('code_redemptions').select('*', head).eq('user_id', userId)),
      countOf(adminDB.from('meal_plans_and_schemas').select('*', head).eq('user_code', userCode)),
      countOf(adminDB.from('weight_logs').select('*', head).eq('user_code', userCode)),
      countOf(adminDB.from('training_logs').select('*', head).eq('user_code', userCode)),
    ];
    if (chat?.id) {
      counts.push(
        countOf(adminDB.from('food_logs').select('*', head).eq('user_id', chat.id)),
        countOf(adminDB.from('chat_conversations').select('*', head).eq('user_id', chat.id))
      );
    }
    return (await Promise.all(counts)).every((count) => count === 0);
  } catch (error) {
    console.error('phone claim: could not check the new account', error?.message || error);
    return false;
  }
}

/**
 * Connect a login to the account that holds the number, and remove the empty account the
 * login started. The login's own row is moved first: once that is done the person is in their
 * old account, and anything that fails after it only leaves an unused row behind.
 * Returns { cleaned } (false when leftovers of the empty account are still there).
 */
async function attachLoginToAccount({ userId, claimantCode, ownerCode, phone, email, now = new Date() }, { clientDB, adminDB }) {
  if (!userId || !ownerCode || !claimantCode || ownerCode === claimantCode) {
    throw fail(400, 'BAD_ATTACH', 'Nothing to connect');
  }
  const stamp = now.toISOString();
  const owner = (await rowsOf(
    adminDB.from('chat_users').select('id, user_code, provider_id, email, onboarding_done, onboarding_data, push_token')
      .eq('user_code', ownerCode).limit(1)
  ))[0];
  if (!owner) throw fail(409, 'OWNER_GONE', 'The existing account was not found');

  const clientPatch = { user_code: ownerCode, phone, updated_at: stamp };
  if (owner.provider_id) clientPatch.provider_id = owner.provider_id;
  const { error: moveError } = await clientDB.from('clients').update(clientPatch).eq('user_id', userId);
  if (moveError) throw moveError;

  try {
    const fresh = (await rowsOf(
      adminDB.from('chat_users').select('email, onboarding_data, push_token, push_platform').eq('user_code', claimantCode).limit(1)
    ))[0] || {};

    // What the phone already gave the empty account moves over, where the old account has none.
    const ownerPatch = { updated_at: stamp };
    if (!owner.email && (email || fresh.email)) ownerPatch.email = email || fresh.email;
    if (!owner.onboarding_data && fresh.onboarding_data && owner.onboarding_done !== true) {
      ownerPatch.onboarding_data = fresh.onboarding_data;
    }
    if (fresh.push_token) {
      ownerPatch.push_token = fresh.push_token;
      ownerPatch.push_platform = fresh.push_platform || null;
    }
    const steps = [adminDB.from('chat_users').update(ownerPatch).eq('user_code', ownerCode)];

    const attributed = await rowsOf(adminDB.from('signup_attributions').select('user_code').eq('user_code', ownerCode).limit(1));
    steps.push(
      attributed.length
        ? adminDB.from('signup_attributions').delete().eq('user_code', claimantCode)
        : adminDB.from('signup_attributions').update({ user_code: ownerCode }).eq('user_code', claimantCode)
    );
    for (const table of ['engagement_snapshots', 'user_message_preferences', 'language_choices']) {
      steps.push(adminDB.from(table).delete().eq('user_code', claimantCode));
    }
    for (const step of steps) {
      const { error } = await step;
      if (error) console.warn('phone claim: a clean-up step failed', error.message || error);
    }

    const { error: deleteError } = await adminDB.from('chat_users').delete().eq('user_code', claimantCode);
    if (deleteError) throw deleteError;
    return { cleaned: true };
  } catch (error) {
    console.error(`phone claim: ${claimantCode} was connected to ${ownerCode} but its empty account is still there`, error?.message || error);
    return { cleaned: false };
  }
}

function attachNotice({ claimantCode, ownerCode, cleaned }) {
  const lines = [
    '*A login was connected to an existing account*',
    `The person proved the phone number on WhatsApp. Account: ${plain(ownerCode, 40)}`,
    `The empty account they had started (${plain(claimantCode, 40)}) was removed.`,
  ];
  if (!cleaned) lines[2] = `The empty account they had started (${plain(claimantCode, 40)}) could NOT be removed. Please remove it by hand.`;
  return lines.join('\n');
}

function supportNotice({ claimantCode, ownerCode, phone, reason }) {
  return [
    '*A client is stuck at the phone step and needs a hand*',
    `Their number (${maskPhone(phone)}) belongs to another account.`,
    `New account: ${plain(claimantCode || '-', 40)}`,
    `Account that holds the number: ${plain(ownerCode || 'more than one', 40)}`,
    `Why it was not connected automatically: ${plain(reason, 160)}`,
    ...(claimantCode && ownerCode
      ? [`Fix it in the dietitian portal: Team → Merge accounts (new ${plain(claimantCode, 40)} → old ${plain(ownerCode, 40)}).`]
      : []),
  ].join('\n');
}

/**
 * Finish a verified claim. Answers with one of:
 *   { outcome: 'attached' }                     the login now opens the existing account
 *   { outcome: 'has_login', hint }              that account has its own sign-in; say which
 *   { outcome: 'needs_support' }                two real accounts; the team was told
 *   { outcome: 'free' }                         nobody holds the number any more
 */
async function completeClaim({ userId, userCode, email, now = new Date() }, { clientDB, adminDB }, { notify = sendTeamNotice } = {}) {
  if (!adminDB || !userId) throw fail(503, 'CLAIM_OFF', 'Confirming a number is not available right now');
  const claim = await latestClaim(userId, { adminDB });
  if (!claim) throw fail(404, 'NO_CLAIM', 'There is no number waiting to be confirmed');

  if (claim.status === 'completed') {
    if (claim.outcome === 'has_login') {
      const again = await findPhoneOwner(claim.phone, { userId, userCode }, { clientDB, adminDB });
      const hint = again.owner?.loginUserId ? await loginHint(again.owner.loginUserId, { clientDB }) : { method: null, email: null };
      return { outcome: 'has_login', hint };
    }
    return { outcome: claim.outcome || 'needs_support' };
  }
  if (claim.status !== 'verified') throw fail(409, 'NOT_VERIFIED', 'The number has not been confirmed yet');
  if (!claim.verified_at || now.getTime() - new Date(claim.verified_at).getTime() > COMPLETE_WITHIN_MS) {
    await setClaim(claim.id, { status: 'expired' }, { adminDB });
    throw fail(410, 'EXPIRED', 'The confirmation is too old. Please confirm the number again.');
  }

  const finish = async (outcome) => {
    await setClaim(claim.id, { status: 'completed', outcome, completed_at: now.toISOString() }, { adminDB });
  };
  const toSupport = async (ownerCode, reason) => {
    await finish('needs_support');
    await notify(supportNotice({ claimantCode: userCode, ownerCode, phone: claim.phone, reason }));
    return { outcome: 'needs_support' };
  };

  const found = await findPhoneOwner(claim.phone, { userId, userCode }, { clientDB, adminDB });
  if (!found.taken) {
    await finish('free');
    return { outcome: 'free' };
  }
  if (found.ambiguous || !found.owner?.userCode) return toSupport(null, 'more than one account holds this number');

  const { owner } = found;
  if (owner.loginUserId) {
    await finish('has_login');
    return { outcome: 'has_login', hint: await loginHint(owner.loginUserId, { clientDB }) };
  }
  if (!userCode || claim.claimant_user_code !== userCode) {
    return toSupport(owner.userCode, 'the login changed accounts while the number was being confirmed');
  }
  if (!(await isFreshAccount({ userId, userCode }, { clientDB, adminDB }))) {
    return toSupport(owner.userCode, 'the new account already has data or a subscription');
  }

  const { cleaned } = await attachLoginToAccount(
    { userId, claimantCode: userCode, ownerCode: owner.userCode, phone: claim.phone, email, now },
    { clientDB, adminDB }
  );
  await finish('attached');
  await notify(attachNotice({ claimantCode: userCode, ownerCode: owner.userCode, cleaned }));
  return { outcome: 'attached' };
}

function createHelpLimiter({ windowMs = 60 * 60 * 1000, max = MAX_HELP_PER_HOUR, now = () => Date.now() } = {}) {
  const hits = new Map();
  return function take(key) {
    const at = now();
    let entry = hits.get(key);
    if (!entry || at - entry.start >= windowMs) {
      if (hits.size >= 5000) hits.clear();
      entry = { start: at, count: 0 };
      hits.set(key, entry);
    }
    entry.count += 1;
    return entry.count <= max;
  };
}

/**
 * "Ask the team to connect it": one tap in the app, no typing. Tells the team which two
 * accounts are involved. Answers { sent }: true when the team was told (now or earlier this
 * hour), false when the notice could not go out, so the app does not promise help in vain.
 */
async function requestHelp({ userId, userCode, phone }, { clientDB, adminDB }, { notify = sendTeamNotice, take } = {}) {
  if (!userId) throw fail(401, 'NO_USER', 'Authorization required');
  if (!PHONE_RE.test(String(phone || ''))) throw fail(400, 'BAD_PHONE', 'A full phone number is required');
  const found = await findPhoneOwner(phone, { userId, userCode }, { clientDB, adminDB });
  if (!found.taken) throw fail(409, 'NOT_TAKEN', 'This phone number is free to use');
  if (take && !take(userId)) return { sent: true };
  const result = await notify(supportNotice({
    claimantCode: userCode,
    ownerCode: found.owner?.userCode || null,
    phone,
    reason: 'the client asked for help from the app',
  }));
  return { sent: result === 'sent' };
}

module.exports = {
  TABLE,
  CODE_ALPHABET,
  CODE_LENGTH,
  CLAIM_TTL_MS,
  COMPLETE_WITHIN_MS,
  MAX_CLAIMS_PER_HOUR,
  claimNumber,
  newCode,
  hashCode,
  claimMessage,
  claimLink,
  maskEmail,
  maskPhone,
  findPhoneOwner,
  startClaim,
  claimStatus,
  isFreshAccount,
  attachLoginToAccount,
  completeClaim,
  createHelpLimiter,
  requestHelp,
};
