// Run: node --test tests/emailUpdates.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

// Keep these tests off MailerLite even if a key is present in the environment.
delete process.env.MAILERLITE_API_KEY;

const { getEmailUpdates, setEmailUpdates, unsubscribe } = require('../services/email-updates');

const TEXT = 'Send me tips and offers by email';
const yes = (extra = {}) => ({ subscribed: true, userId: 'u1', text: TEXT, ...extra });
const no = { subscribed: false, userId: 'u1' };
const NOW = new Date('2026-12-28T10:00:00Z');
const TOKEN = '3f1f5a0e-6f0a-4a53-9f0d-0c2a4f1f7b11';

function fakeDB(rows = [], fail = false) {
  const from = (table) => {
    assert.equal(table, 'email_subscriptions');
    const q = { op: 'select', filters: [], payload: null };
    const run = () => {
      if (fail) return { data: null, error: { message: 'down' } };
      const hit = rows.filter((r) => q.filters.every(([k, v]) => r[k] === v));
      if (q.op === 'update') hit.forEach((r) => Object.assign(r, q.payload));
      if (q.op === 'upsert') {
        const old = rows.find((r) => r.user_id === q.payload.user_id);
        if (old) Object.assign(old, q.payload);
        else rows.push({ unsubscribe_token: TOKEN, ...q.payload });
      }
      return { data: hit, error: null };
    };
    const b = {
      select() { return b; },
      update(p) { q.op = 'update'; q.payload = p; return b; },
      upsert(p, o) { assert.equal(o.onConflict, 'user_id'); q.op = 'upsert'; q.payload = p; return b; },
      eq(k, v) { q.filters.push([k, v]); return b; },
      maybeSingle() { const r = run(); return Promise.resolve({ data: r.data?.[0] || null, error: r.error }); },
      then(ok, no) { return Promise.resolve(run()).then(ok, no); },
    };
    return b;
  };
  return { clientDB: { from }, rows };
}

test('nobody is on the list until they say yes', async () => {
  const db = fakeDB();
  assert.deepEqual(await getEmailUpdates('u1', db), { subscribed: false });
});

test('only a real true subscribes; anything unclear is refused and saves nothing', async () => {
  const db = fakeDB();
  for (const subscribed of [undefined, null, 'true', 'false', 1, 0, {}, []]) {
    await assert.rejects(setEmailUpdates('u1', yes({ subscribed }), db), { status: 400 }, String(subscribed));
  }
  await assert.rejects(setEmailUpdates('u1', undefined, db), { status: 400 });
  assert.equal(db.rows.length, 0);
});

test('a yes keeps when, where and the exact words', async () => {
  const db = fakeDB();
  await setEmailUpdates('u1', yes({ language: 'he', source: 'signup', text: ' שלחו לי מיילים ', user_id: 'someone-else' }), { ...db, now: NOW });
  assert.equal(db.rows.length, 1);
  const { user_id, language, source, consent_text, consented_at } = db.rows[0];
  assert.deepEqual(
    { user_id, language, source, consent_text, consented_at },
    { user_id: 'u1', language: 'he', source: 'signup', consent_text: 'שלחו לי מיילים', consented_at: NOW.toISOString() },
  );
});

test('a choice made on another account, or without its words, is refused', async () => {
  const db = fakeDB();
  await assert.rejects(setEmailUpdates('u2', yes(), db), { status: 409 });
  await assert.rejects(setEmailUpdates('u2', no, db), { status: 409 });
  for (const text of [undefined, '', '  ', 5, 'x'.repeat(301)]) {
    await assert.rejects(setEmailUpdates('u1', yes({ text }), db), { status: 400 });
  }
  assert.equal(db.rows.length, 0);
});

test('a no before any yes leaves no trace', async () => {
  const db = fakeDB();
  assert.deepEqual(await setEmailUpdates('u1', no, db), { subscribed: false });
  assert.equal(db.rows.length, 0);
});

test('off in Settings, then on again: a new yes with a new date', async () => {
  const other = { user_id: 'u2', subscribed: true };
  const db = fakeDB();
  await setEmailUpdates('u1', yes(), { ...db, now: NOW });
  db.rows.push(other);
  await setEmailUpdates('u1', no, { ...db, now: NOW });
  assert.equal(other.subscribed, true);
  assert.equal(db.rows[0].subscribed, false);
  assert.equal(db.rows[0].unsubscribed_at, NOW.toISOString());
  const later = new Date('2027-01-02T10:00:00Z');
  await setEmailUpdates('u1', yes(), { ...db, now: later });
  assert.equal(db.rows[0].subscribed, true);
  assert.equal(db.rows[0].unsubscribed_at, null);
  assert.equal(db.rows[0].consented_at, later.toISOString());
});

test('the link in the email works without signing in, twice, and only for its owner', async () => {
  const db = fakeDB([
    { user_id: 'u1', subscribed: true, unsubscribe_token: TOKEN },
    { user_id: 'u2', subscribed: true, unsubscribe_token: '00000000-0000-4000-8000-000000000000' },
  ]);
  await unsubscribe(TOKEN.toUpperCase(), { ...db, now: NOW });
  await unsubscribe(TOKEN, { ...db, now: new Date('2027-01-01T00:00:00Z') });
  assert.equal(db.rows[0].subscribed, false);
  assert.equal(db.rows[0].unsubscribed_at, NOW.toISOString()); // the first time counts
  assert.equal(db.rows[1].subscribed, true);
});

test('a broken link is refused; an unknown one gives nothing away', async () => {
  const db = fakeDB([{ user_id: 'u1', subscribed: true, unsubscribe_token: TOKEN }]);
  for (const bad of [undefined, '', 'abc', ['x'], `${TOKEN}x`]) {
    await assert.rejects(unsubscribe(bad, db), { status: 400 });
  }
  assert.deepEqual(await unsubscribe('11111111-1111-4111-8111-111111111111', db), { subscribed: false });
  assert.equal(db.rows[0].subscribed, true);
});

test('a database error is never reported as done', async () => {
  const db = fakeDB([], true);
  await assert.rejects(unsubscribe(TOKEN, db), { status: 500 });
  await assert.rejects(setEmailUpdates('u1', yes(), db), { status: 500 });
  await assert.rejects(getEmailUpdates('u1', db), { status: 500 });
});

test('a yes that waited on the phone keeps the time of the tick, and never undoes a later no', async () => {
  const db = fakeDB();
  const at = (hours) => new Date(NOW.getTime() + hours * 3600_000);
  await setEmailUpdates('u1', yes({ agoMs: 2 * 3600_000 }), { ...db, now: NOW });
  assert.equal(db.rows[0].consented_at, at(-2).toISOString());

  // The reply was lost, they unsubscribed from the email, and the phone sends the same yes again.
  await unsubscribe(TOKEN, { ...db, now: at(1) });
  assert.deepEqual(await setEmailUpdates('u1', yes({ agoMs: 5 * 3600_000 }), { ...db, now: at(3) }), { subscribed: false });
  assert.equal(db.rows[0].subscribed, false);
  assert.equal(db.rows[0].unsubscribed_at, at(1).toISOString());

  // A new tick after that is a new yes. An older one does not replace it.
  assert.deepEqual(await setEmailUpdates('u1', yes({ agoMs: 0 }), { ...db, now: at(4) }), { subscribed: true });
  await setEmailUpdates('u1', yes({ agoMs: 6 * 3600_000, text: 'older words' }), { ...db, now: at(4) });
  assert.equal(db.rows[0].consent_text, TEXT);
  assert.equal(db.rows[0].consented_at, at(4).toISOString());
});

test('a strange waiting time never gives a date in the future or years back', async () => {
  for (const [agoMs, days] of [[-5, 0], ['x', 0], [undefined, 0], [Infinity, 0], [1e15, 90]]) {
    const db = fakeDB();
    await setEmailUpdates('u1', yes({ agoMs }), { ...db, now: NOW });
    assert.equal(db.rows[0].consented_at, new Date(NOW.getTime() - days * 86_400_000).toISOString(), String(agoMs));
  }
});
