const test = require('node:test');
const assert = require('node:assert/strict');
const { buildContactNotice, sendContactNotice, contactMessageRow } = require('../services/contact-notice');
const { createLookupLimiter } = require('../modules/invite/lookup-limit');

const enquiry = {
  fullName: 'Dana Levi',
  email: 'dana@example.com',
  phone: '050-0000000',
  message: '[Partner programme] Business: Example Gym\nWe have 300 members.',
};

test('the saved row uses only columns the contact_messages table has, and no IP address', () => {
  const columns = ['id', 'full_name', 'email', 'phone', 'message', 'user_agent', 'created_at', 'updated_at', 'status', 'priority', 'assigned_to', 'notes'];
  const row = contactMessageRow(enquiry, { userAgent: 'Mozilla/5.0', now: () => new Date('2026-12-01T10:00:00Z') });
  for (const key of Object.keys(row)) assert.ok(columns.includes(key), `${key} is not a column`);
  assert.equal('ip_address' in row, false);
  assert.deepEqual(row, {
    full_name: 'Dana Levi', email: 'dana@example.com', phone: '050-0000000',
    message: enquiry.message, user_agent: 'Mozilla/5.0', created_at: '2026-12-01T10:00:00.000Z',
  });
  assert.equal(contactMessageRow({ fullName: 'A', email: 'a@example.com', message: 'Hi' }).phone, null);
});

test('a partner enquiry is named as one and carries the contact details', () => {
  const text = buildContactNotice(enquiry);
  assert.match(text, /^\*New partner enquiry from the website\*\n/);
  assert.match(text, /Name: Dana Levi/);
  assert.match(text, /Email: dana@example\.com/);
  assert.match(text, /Phone: 050-0000000/);
  assert.match(text, /Message: \[Partner programme\] Business: Example Gym We have 300 members\./);
});

test('an ordinary message gets the plain title and no phone line when there is none', () => {
  const text = buildContactNotice({ fullName: 'A', email: 'a@example.com', message: 'Hello' });
  assert.match(text, /^\*New message from the website contact form\*/);
  assert.doesNotMatch(text, /Phone:/);
});

test('visitor text cannot add Slack links or mentions, and long text is cut', () => {
  const text = buildContactNotice({ fullName: '<!channel>', email: 'a@example.com', message: `<https://bad.example|click> & ${'x'.repeat(3000)}` });
  assert.doesNotMatch(text, /<!channel>|<https:/);
  assert.match(text, /Name: &lt;!channel&gt;/);
  assert.match(text, /&lt;https:\/\/bad\.example\|click&gt; &amp; x+…$/);
  assert.ok(text.length < 1600);
});

test('the team mention is added only for a real Slack member id', () => {
  assert.match(buildContactNotice(enquiry, { mention: 'U0ABCDEF12' }), /\* <@U0ABCDEF12>\n/);
  assert.doesNotMatch(buildContactNotice(enquiry, { mention: '!channel' }), /<@|<!/);
});

test('without a webhook nothing is sent', async () => {
  let calls = 0;
  const result = await sendContactNotice(enquiry, { webhookUrl: '', fetchImpl: async () => { calls += 1; } });
  assert.equal(result, 'skipped');
  assert.equal(calls, 0);
});

test('posts the text as JSON to the webhook', async () => {
  const seen = [];
  const result = await sendContactNotice(enquiry, {
    webhookUrl: 'https://hooks.example/test', mention: '',
    fetchImpl: async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200 }; },
  });
  assert.equal(result, 'sent');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://hooks.example/test');
  assert.equal(seen[0].init.method, 'POST');
  assert.match(JSON.parse(seen[0].init.body).text, /New partner enquiry/);
});

test('a refused, broken or hanging webhook never throws', async () => {
  assert.equal(await sendContactNotice(enquiry, { webhookUrl: 'https://hooks.example/x', fetchImpl: async () => ({ ok: false, status: 500 }) }), 'failed');
  assert.equal(await sendContactNotice(enquiry, { webhookUrl: 'https://hooks.example/x', fetchImpl: async () => { throw new Error('network'); } }), 'failed');
  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  assert.equal(await sendContactNotice(enquiry, { webhookUrl: 'https://hooks.example/x', fetchImpl: hanging, timeoutMs: 20 }), 'failed');
});

test('the contact form limit lets five through a minute per caller, with its own message', () => {
  let clock = 0;
  const limiter = createLookupLimiter({ max: 5, now: () => clock, message: 'Too many messages. Please try again in a minute.', code: 'too_many_messages' });
  const run = (ip) => {
    const out = { status: 200, body: null, headers: {} };
    const res = { set: (k, v) => { out.headers[k] = v; }, status: (s) => { out.status = s; return res; }, json: (b) => { out.body = b; return res; } };
    let passed = false;
    limiter({ headers: { 'x-forwarded-for': ip } }, res, () => { passed = true; });
    return { passed, ...out };
  };
  for (let i = 0; i < 5; i += 1) assert.equal(run('1.1.1.1').passed, true);
  const blocked = run('1.1.1.1');
  assert.equal(blocked.passed, false);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, 'too_many_messages');
  assert.equal(run('2.2.2.2').passed, true);
  clock = 61 * 1000;
  assert.equal(run('1.1.1.1').passed, true);
});
