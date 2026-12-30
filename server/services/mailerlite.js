// Copies an email yes or no to MailerLite, so the welcome sequence can run there.
// Off when MAILERLITE_API_KEY is not set. A failure only logs a warning: the person's
// own opt-in or opt-out is already saved, and this must never fail or slow that request.

const API = 'https://connect.mailerlite.com/api/subscribers';
const TIMEOUT_MS = 4000;

function apiKey() {
  return String(process.env.MAILERLITE_API_KEY || '').trim();
}

function groupId(language) {
  const key = language === 'he' ? 'MAILERLITE_GROUP_HE' : 'MAILERLITE_GROUP_EN';
  return String(process.env[key] || '').trim();
}

/** MailerLite wants `yyyy-MM-dd HH:mm:ss`. */
function mailerDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function warn(what, detail) {
  console.warn(`MailerLite ${what}:`, detail);
}

async function postSubscriber(body, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const key = apiKey();
  if (!key || typeof fetchImpl !== 'function') return 'skipped';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      warn('request was not accepted', res && res.status);
      return 'failed';
    }
    return 'sent';
  } catch (error) {
    warn('request failed', error && error.name);
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}

async function loadPerson(userId, { clientDB, adminDB }) {
  const { data: client } = await clientDB
    .from('clients')
    .select('email, first_name, full_name, user_code')
    .eq('user_id', userId)
    .maybeSingle();
  let email = String(client?.email || '').trim();
  if (!email && clientDB?.auth?.admin?.getUserById) {
    const { data } = await clientDB.auth.admin.getUserById(userId);
    email = String(data?.user?.email || '').trim();
  }
  const name = String(client?.first_name || '').trim()
    || String(client?.full_name || '').trim().split(/\s+/)[0]
    || '';
  let hasLoggedMeal;
  if (adminDB && client?.user_code) {
    try {
      const { data: chat } = await adminDB.from('chat_users').select('id').eq('user_code', client.user_code).maybeSingle();
      if (chat?.id) {
        const { data: logs } = await adminDB.from('food_logs').select('id').eq('user_id', chat.id).limit(1);
        hasLoggedMeal = Array.isArray(logs) && logs.length > 0;
      }
    } catch (error) {
      warn('meal lookup failed', error && error.message);
    }
  }
  return { email, name, hasLoggedMeal };
}

/** Upsert the subscriber into the Hebrew or English group. Never throws. */
async function syncOnSubscribe(userId, { language, consentedAt }, deps = {}) {
  if (!apiKey()) return 'skipped';
  try {
    const person = await loadPerson(userId, deps);
    if (!person.email) {
      warn('subscribe skipped', 'no email');
      return 'skipped';
    }
    const fields = { language: language === 'he' ? 'he' : 'en' };
    if (person.name) fields.name = person.name;
    if (person.hasLoggedMeal !== undefined) fields.has_logged_meal = person.hasLoggedMeal ? 'true' : 'false';
    const body = {
      email: person.email,
      fields,
      status: 'active',
      resubscribe: true,
    };
    const group = groupId(language);
    if (group) body.groups = [group];
    const subscribedAt = mailerDate(consentedAt);
    if (subscribedAt) body.subscribed_at = subscribedAt;
    return postSubscriber(body, deps);
  } catch (error) {
    warn('subscribe failed', error && error.message);
    return 'failed';
  }
}

/** Mark the subscriber unsubscribed. Never throws. */
async function syncOnUnsubscribe(userId, { now = new Date() } = {}, deps = {}) {
  if (!apiKey()) return 'skipped';
  try {
    const person = await loadPerson(userId, deps);
    if (!person.email) {
      warn('unsubscribe skipped', 'no email');
      return 'skipped';
    }
    const body = { email: person.email, status: 'unsubscribed' };
    const unsubscribedAt = mailerDate(now);
    if (unsubscribedAt) body.unsubscribed_at = unsubscribedAt;
    return postSubscriber(body, deps);
  } catch (error) {
    warn('unsubscribe failed', error && error.message);
    return 'failed';
  }
}

function queue(work) {
  if (!apiKey()) return;
  Promise.resolve().then(work).catch((error) => warn('sync failed', error && error.message));
}

function queueSubscribe(userId, info, deps) {
  queue(() => syncOnSubscribe(userId, info, deps));
}

function queueUnsubscribe(userId, info, deps) {
  queue(() => syncOnUnsubscribe(userId, info, deps));
}

module.exports = {
  syncOnSubscribe,
  syncOnUnsubscribe,
  queueSubscribe,
  queueUnsubscribe,
  mailerDate,
};
