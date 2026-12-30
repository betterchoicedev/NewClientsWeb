// Run: node --test tests/mailerlite.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const { setEmailUpdates, unsubscribe } = require('../services/email-updates');
const { syncOnSubscribe, syncOnUnsubscribe, mailerDate } = require('../services/mailerlite');

const TEXT = 'Send me tips and offers by email';
const NOW = new Date('2026-12-28T10:00:00Z');
const TOKEN = '3f1f5a0e-6f0a-4a53-9f0d-0c2a4f1f7b11';
const SAVED = {
  MAILERLITE_API_KEY: process.env.MAILERLITE_API_KEY,
  MAILERLITE_GROUP_HE: process.env.MAILERLITE_GROUP_HE,
  MAILERLITE_GROUP_EN: process.env.MAILERLITE_GROUP_EN,
};

function setEnv(vars) {
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function restoreEnv() {
  setEnv(SAVED);
}

test.after(restoreEnv);

function fakeDB(tables) {
  const from = (table) => {
    const q = { op: 'select', filters: [], payload: null, limit: null };
    const rows = () => (tables[table] ||= []);
    const hit = () => rows().filter((r) => q.filters.every(([k, v]) => r[k] === v));
    const run = () => {
      const found = hit();
      if (q.op === 'update') found.forEach((r) => Object.assign(r, q.payload));
      if (q.op === 'upsert') {
        const old = rows().find((r) => r.user_id === q.payload.user_id);
        if (old) Object.assign(old, q.payload);
        else rows().push({ unsubscribe_token: TOKEN, ...q.payload });
      }
      const data = q.limit == null ? found : found.slice(0, q.limit);
      return { data, error: null };
    };
    const b = {
      select() { return b; },
      update(p) { q.op = 'update'; q.payload = p; return b; },
      upsert(p) { q.op = 'upsert'; q.payload = p; return b; },
      eq(k, v) { q.filters.push([k, v]); return b; },
      limit(n) { q.limit = n; return b; },
      maybeSingle() { const r = run(); return Promise.resolve({ data: r.data?.[0] || null, error: r.error }); },
      then(ok, no) { return Promise.resolve(run()).then(ok, no); },
    };
    return b;
  };
  return { from, tables };
}

function personDBs({ meal = false } = {}) {
  return {
    clientDB: fakeDB({
      clients: [{ user_id: 'u1', email: 'dana@example.com', first_name: 'Dana', user_code: 'ABC' }],
      email_subscriptions: [],
    }),
    adminDB: fakeDB({
      chat_users: [{ id: 'c1', user_code: 'ABC' }],
      food_logs: meal ? [{ id: 'm1', user_id: 'c1' }] : [],
    }),
  };
}

function mockFetch(impl) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init, body: JSON.parse(init.body) });
    return impl ? impl(url, init) : { ok: true, status: 200 };
  };
  return { seen, fetchImpl };
}

test('dates go to MailerLite as yyyy-MM-dd HH:mm:ss', () => {
  assert.equal(mailerDate(NOW), '2026-12-28 10:00:00');
});

test('without an API key nothing is sent', async () => {
  setEnv({ MAILERLITE_API_KEY: '' });
  const { seen, fetchImpl } = mockFetch();
  const dbs = personDBs();
  assert.equal(await syncOnSubscribe('u1', { language: 'en', consentedAt: NOW }, { ...dbs, fetchImpl }), 'skipped');
  assert.equal(await syncOnUnsubscribe('u1', { now: NOW }, { ...dbs, fetchImpl }), 'skipped');
  assert.equal(seen.length, 0);
  restoreEnv();
});

test('a yes upserts the subscriber into the matching language group', async () => {
  setEnv({ MAILERLITE_API_KEY: 'test-key', MAILERLITE_GROUP_HE: 'group-he', MAILERLITE_GROUP_EN: 'group-en' });
  const { seen, fetchImpl } = mockFetch();
  const dbs = personDBs({ meal: true });
  assert.equal(await syncOnSubscribe('u1', { language: 'he', consentedAt: NOW }, { ...dbs, fetchImpl }), 'sent');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://connect.mailerlite.com/api/subscribers');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer test-key');
  assert.deepEqual(seen[0].body, {
    email: 'dana@example.com',
    fields: { language: 'he', name: 'Dana', has_logged_meal: 'true' },
    status: 'active',
    resubscribe: true,
    groups: ['group-he'],
    subscribed_at: '2026-12-28 10:00:00',
  });

  const english = mockFetch();
  await syncOnSubscribe('u1', { language: 'en', consentedAt: NOW }, { ...personDBs(), fetchImpl: english.fetchImpl });
  assert.deepEqual(english.seen[0].body.groups, ['group-en']);
  assert.equal(english.seen[0].body.fields.has_logged_meal, 'false');
  restoreEnv();
});

test('a no marks the subscriber unsubscribed', async () => {
  setEnv({ MAILERLITE_API_KEY: 'test-key' });
  const { seen, fetchImpl } = mockFetch();
  assert.equal(await syncOnUnsubscribe('u1', { now: NOW }, { ...personDBs(), fetchImpl }), 'sent');
  assert.deepEqual(seen[0].body, {
    email: 'dana@example.com',
    status: 'unsubscribed',
    unsubscribed_at: '2026-12-28 10:00:00',
  });
  restoreEnv();
});

test('a refused, broken or hanging MailerLite call never throws', async () => {
  setEnv({ MAILERLITE_API_KEY: 'test-key' });
  const dbs = personDBs();
  assert.equal(await syncOnSubscribe('u1', { language: 'en', consentedAt: NOW }, {
    ...dbs, fetchImpl: async () => ({ ok: false, status: 500 }),
  }), 'failed');
  assert.equal(await syncOnUnsubscribe('u1', { now: NOW }, {
    ...dbs, fetchImpl: async () => { throw new Error('network'); },
  }), 'failed');
  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  assert.equal(await syncOnSubscribe('u1', { language: 'en', consentedAt: NOW }, {
    ...dbs, fetchImpl: hanging, timeoutMs: 20,
  }), 'failed');
  restoreEnv();
});

test('opting in or out still succeeds when MailerLite is down, and does not wait for it', async () => {
  setEnv({ MAILERLITE_API_KEY: 'test-key', MAILERLITE_GROUP_EN: 'group-en' });
  const dbs = personDBs();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const fetchImpl = async () => { await held; return { ok: false, status: 500 }; };
  const started = Date.now();
  assert.deepEqual(
    await setEmailUpdates('u1', { subscribed: true, userId: 'u1', text: TEXT, language: 'en' }, { ...dbs, now: NOW, fetchImpl }),
    { subscribed: true },
  );
  assert.ok(Date.now() - started < 200);
  assert.equal(dbs.clientDB.tables.email_subscriptions[0].subscribed, true);

  assert.deepEqual(await setEmailUpdates('u1', { subscribed: false, userId: 'u1' }, { ...dbs, now: NOW, fetchImpl }), { subscribed: false });
  dbs.clientDB.tables.email_subscriptions[0].subscribed = true;
  dbs.clientDB.tables.email_subscriptions[0].unsubscribe_token = TOKEN;
  assert.deepEqual(await unsubscribe(TOKEN, { ...dbs, now: NOW, fetchImpl }), { subscribed: false });
  release();
  restoreEnv();
});
