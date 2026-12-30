// Emails with tips and offers: who said yes, and the one-tap way out.
// Table email_subscriptions on the Clients DB (sql/email_subscriptions.sql).
// A person is on the list only after ticking the box themselves; no other code writes here.
// After a yes or a no is saved, MailerLite is told in the background (services/mailerlite.js).

const TABLE = 'email_subscriptions';
const mailerlite = require('./mailerlite');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_TEXT = 300;
const MAX_WAIT_MS = 90 * 86_400_000;

function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

async function getEmailUpdates(userId, { clientDB }) {
  const { data, error } = await clientDB.from(TABLE).select('subscribed').eq('user_id', userId).maybeSingle();
  if (error) throw httpError(500, 'Could not read the email choice', 'db_error');
  return { subscribed: data?.subscribed === true };
}

/**
 * When they ticked the box. A yes can wait on the phone until there is a connection; the app says for
 * how long, not at what time, because a phone's clock can be wrong.
 */
function tickedAt(agoMs, now) {
  const ago = Number.isFinite(agoMs) ? Math.min(Math.max(agoMs, 0), MAX_WAIT_MS) : 0;
  return new Date(now.getTime() - ago);
}

async function setEmailUpdates(userId, body, deps = {}) {
  const { clientDB, now = new Date() } = deps;
  // Only a real true or false: a missing or odd value must never read as a yes.
  if (typeof body?.subscribed !== 'boolean') throw httpError(400, 'subscribed must be true or false', 'bad_choice');
  // The app says whose choice this is. After a change of account on the same phone it is refused.
  if (body.userId !== userId) throw httpError(409, 'This choice belongs to another account', 'other_account');
  if (!body.subscribed) {
    const { data, error } = await clientDB
      .from(TABLE)
      .update({ subscribed: false, unsubscribed_at: now.toISOString() })
      .eq('user_id', userId)
      .eq('subscribed', true)
      .select('user_id');
    if (error) throw httpError(500, 'Could not save the email choice', 'db_error');
    if (data && data.length) mailerlite.queueUnsubscribe(userId, { now }, deps);
    return { subscribed: false };
  }
  // The exact words this person saw, sent by the app version that showed them.
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > MAX_TEXT) throw httpError(400, 'The words they agreed to are missing', 'bad_text');
  const consentedAt = tickedAt(body.agoMs, now);
  const { data: row, error: readError } = await clientDB
    .from(TABLE)
    .select('subscribed, consented_at, unsubscribed_at')
    .eq('user_id', userId)
    .maybeSingle();
  if (readError) throw httpError(500, 'Could not read the email choice', 'db_error');
  // A yes that arrives late never undoes a later no, and never replaces a newer yes.
  const newest = row && (row.subscribed ? row.consented_at : row.unsubscribed_at);
  if (newest && new Date(newest) >= consentedAt) return { subscribed: row.subscribed === true };
  const language = body.language === 'he' ? 'he' : 'en';
  const { error } = await clientDB.from(TABLE).upsert(
    {
      user_id: userId,
      subscribed: true,
      language,
      source: body.source === 'signup' ? 'signup' : 'settings',
      consent_text: text,
      consented_at: consentedAt.toISOString(),
      unsubscribed_at: null,
    },
    { onConflict: 'user_id' },
  );
  if (error) throw httpError(500, 'Could not save the email choice', 'db_error');
  mailerlite.queueSubscribe(userId, { language, consentedAt }, deps);
  return { subscribed: true };
}

/** From the link in an email, with no sign-in. The answer is the same for an unknown link. */
async function unsubscribe(token, deps = {}) {
  const { clientDB, now = new Date() } = deps;
  if (typeof token !== 'string' || !UUID.test(token)) throw httpError(400, 'This link is not complete', 'bad_link');
  const { data, error } = await clientDB
    .from(TABLE)
    .update({ subscribed: false, unsubscribed_at: now.toISOString() })
    .eq('unsubscribe_token', token.toLowerCase())
    .eq('subscribed', true)
    .select('user_id');
  if (error) throw httpError(500, 'Could not unsubscribe', 'db_error');
  if (data && data[0]?.user_id) mailerlite.queueUnsubscribe(data[0].user_id, { now }, deps);
  return { subscribed: false };
}

module.exports = { getEmailUpdates, setEmailUpdates, unsubscribe };
