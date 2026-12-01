// Tells the team when someone sends the website contact form (the Partners page uses it too).
// The message is always saved to contact_messages first; this notice is extra and must never
// fail or slow the visitor's request. Off when SLACK_WEBHOOK_URL is not set.

const TIMEOUT_MS = 3000;
const MAX_MESSAGE = 1200;

function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Slack reads &, < and > as markup; visitor text must stay plain text (no links, no mentions).
function plain(value, max) {
  return clip(value, max).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildContactNotice({ fullName, email, phone, message } = {}, { mention } = {}) {
  const isPartner = /^\s*\[Partner programme\]/i.test(String(message || ''));
  const title = isPartner ? 'New partner enquiry from the website' : 'New message from the website contact form';
  const who = /^[UW][A-Z0-9]{6,}$/.test(String(mention || '')) ? ` <@${mention}>` : '';
  const lines = [
    `*${title}*${who}`,
    `Name: ${plain(fullName, 120) || '-'}`,
    `Email: ${plain(email, 160) || '-'}`,
  ];
  if (clip(phone, 40)) lines.push(`Phone: ${plain(phone, 40)}`);
  lines.push(`Message: ${plain(message, MAX_MESSAGE) || '-'}`);
  return lines.join('\n');
}

// The row saved to contact_messages. Only columns that table has: an unknown column makes the
// whole insert fail (an `ip_address` field did exactly that, so no message was ever saved).
// The visitor's IP address is deliberately not stored.
function contactMessageRow({ fullName, email, phone, message } = {}, { userAgent, now = () => new Date() } = {}) {
  return {
    full_name: clip(fullName, 200),
    email: clip(email, 200),
    phone: clip(phone, 40) || null,
    message: String(message ?? '').trim().slice(0, 5000),
    user_agent: clip(userAgent, 300) || null,
    created_at: now().toISOString(),
  };
}

/** Resolves to 'sent', 'skipped' (no webhook configured) or 'failed'. Never throws. */
async function sendContactNotice(fields, {
  webhookUrl = process.env.SLACK_WEBHOOK_URL,
  mention = process.env.SLACK_ALERT_MENTION,
  fetchImpl = globalThis.fetch,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  if (!webhookUrl || typeof fetchImpl !== 'function') return 'skipped';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: buildContactNotice(fields, { mention }) }),
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      console.error('Contact notice was not accepted:', res && res.status);
      return 'failed';
    }
    return 'sent';
  } catch (error) {
    console.error('Contact notice failed:', error && error.name);
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { buildContactNotice, sendContactNotice, contactMessageRow };
