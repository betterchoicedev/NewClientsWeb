// One short message to the team's Slack channel. Off when SLACK_WEBHOOK_URL is not set.
// A notice is always extra: it never throws and never slows the request that sent it.

const TIMEOUT_MS = 3000;

// Slack reads &, < and > as markup. Text that came from a person must stay plain text.
function plain(value, max = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const clipped = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return clipped.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Resolves to 'sent', 'skipped' (no webhook configured) or 'failed'. Never throws. */
async function sendTeamNotice(text, {
  webhookUrl = process.env.SLACK_WEBHOOK_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  if (!webhookUrl || typeof fetchImpl !== 'function' || !text) return 'skipped';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      console.error('Team notice was not accepted:', res && res.status);
      return 'failed';
    }
    return 'sent';
  } catch (error) {
    console.error('Team notice failed:', error && error.name);
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { plain, sendTeamNotice };
