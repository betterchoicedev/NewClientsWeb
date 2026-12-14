// Run: node --test tests/phoneClaim.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const svc = require('../services/phone-claim');
const { plain, sendTeamNotice } = require('../services/team-notice');

// ── In-memory Supabase stand-in ─────────────────────────────────────────────────────

function fakeDB(tables = {}, { users = {}, failing = [] } = {}) {
  const from = (table) => {
    const q = { op: 'select', filters: [], payload: null, head: false, order: null, limit: null };
    const rows = () => (tables[table] ||= []);
    const run = () => {
      if (failing.includes(`${q.op}:${table}`)) return { data: null, count: null, error: { message: `${q.op} on ${table} failed` } };
      if (q.op === 'insert') {
        rows().push(...q.payload.map((r) => ({ ...r })));
        return { data: null, error: null };
      }
      let hit = rows().filter((row) => q.filters.every((f) => f(row)));
      if (q.op === 'update') {
        hit.forEach((r) => Object.assign(r, q.payload));
        return { data: null, error: null };
      }
      if (q.op === 'delete') {
        tables[table] = rows().filter((row) => !hit.includes(row));
        return { data: null, error: null };
      }
      if (q.head) return { data: null, count: hit.length, error: null };
      if (q.order) {
        const [col, asc] = q.order;
        hit = [...hit].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1));
      }
      if (q.limit != null) hit = hit.slice(0, q.limit);
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const b = {
      select(_cols, opts) { if (opts?.head) q.head = true; return b; },
      update(patch) { q.op = 'update'; q.payload = patch; return b; },
      insert(list) { q.op = 'insert'; q.payload = list; return b; },
      delete() { q.op = 'delete'; return b; },
      eq(col, val) { q.filters.push((r) => r[col] === val); return b; },
      gte(col, val) { q.filters.push((r) => String(r[col]) >= String(val)); return b; },
      order(col, opts) { q.order = [col, opts?.ascending !== false]; return b; },
      limit(n) { q.limit = n; return b; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return b;
  };
  const auth = {
    admin: {
      async getUserById(id) {
        return users[id] ? { data: { user: users[id] }, error: null } : { data: { user: null }, error: { message: 'not found' } };
      },
    },
  };
  return { from, auth, tables };
}

const NEW_LOGIN = '11111111-1111-4111-8111-111111111111';
const OLD_LOGIN = '22222222-2222-4222-8222-222222222222';
const COACH = '33333333-3333-4333-8333-333333333333';
const PHONE = '+972501234567';
const ENV = { PHONE_CLAIM_WHATSAPP_NUMBER: '+972 55-000 0000' };
const T0 = new Date('2026-12-08T10:00:00.000Z');
const after = (ms) => new Date(T0.getTime() + ms);
const MIN = 60 * 1000;

/** A WhatsApp-only account that holds the number, and a login that has just started signing up. */
function world({ ownerLogin = false, newAccount = {}, chat = {}, clients = {}, users = {}, failing = [] } = {}) {
  const clientDB = fakeDB({
    clients: [
      { user_id: NEW_LOGIN, user_code: 'NEWONE', phone: null, provider_id: null, onboarding_completed: false, subscription_status: null, ...newAccount },
      ...(ownerLogin ? [{ user_id: OLD_LOGIN, user_code: 'OLDONE', phone: PHONE, onboarding_completed: true }] : []),
    ],
    ...clients,
  }, { users, failing });
  const adminDB = fakeDB({
    chat_users: [
      { id: 1, user_code: 'OLDONE', whatsapp_number: PHONE, phone_number: null, provider_id: COACH, email: null, onboarding_done: true, onboarding_data: null, push_token: null },
      { id: 2, user_code: 'NEWONE', whatsapp_number: null, phone_number: null, provider_id: null, email: 'new@example.com', onboarding_done: false, onboarding_data: { step: 3 }, push_token: 'tok', push_platform: 'ios' },
    ],
    signup_attributions: [{ user_code: 'NEWONE', source: 'ad' }],
    engagement_snapshots: [{ user_code: 'NEWONE' }, { user_code: 'OLDONE' }],
    ...chat,
  }, { failing });
  return { clientDB, adminDB };
}

const start = (deps, extra = {}) => svc.startClaim({ userId: NEW_LOGIN, userCode: 'NEWONE', phone: PHONE, lang: 'he', now: T0, env: ENV, ...extra }, deps);
const complete = (deps, extra = {}, notes = []) => svc.completeClaim(
  { userId: NEW_LOGIN, userCode: 'NEWONE', email: 'new@example.com', now: after(MIN), ...extra },
  deps,
  { notify: async (text) => { notes.push(text); return 'sent'; } }
);
/** What the AI server does when the WhatsApp message arrives from the right number. */
function verify(deps, at = after(30 * 1000)) {
  const claim = deps.adminDB.tables.phone_claims.find((row) => row.status === 'pending');
  Object.assign(claim, { status: 'verified', verified_at: at.toISOString() });
}

// ── Small pieces ────────────────────────────────────────────────────────────────────

test('the WhatsApp proof is off until our number is set', () => {
  assert.equal(svc.claimNumber({}), null);
  assert.equal(svc.claimNumber({ PHONE_CLAIM_WHATSAPP_NUMBER: 'soon' }), null);
  assert.equal(svc.claimNumber(ENV), '972550000000');
});

test('codes use the safe alphabet and hash the same with or without the prefix', () => {
  const code = svc.newCode();
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  const expected = crypto.createHash('sha256').update(code).digest('hex');
  assert.equal(svc.hashCode(code), expected);
  assert.equal(svc.hashCode(`bc-${code.toLowerCase()}`), expected);
  assert.equal(svc.hashCode(` BC${code} `), expected);
});

test('the link opens WhatsApp to our number with the sentence already typed', () => {
  const link = svc.claimLink('972550000000', 'ABCDEFGH', 'en');
  assert.ok(link.startsWith('https://wa.me/972550000000?text='));
  assert.equal(decodeURIComponent(link.split('?text=')[1]), 'Connect this WhatsApp number to my BetterChoice app account. Code: BC-ABCDEFGH');
  assert.match(svc.claimMessage('ABCDEFGH', 'he'), /קוד: BC-ABCDEFGH$/);
});

test('addresses and numbers are masked', () => {
  assert.equal(svc.maskEmail('dana.levi@gmail.com'), 'd•••@gmail.com');
  assert.equal(svc.maskEmail('nope'), null);
  assert.equal(svc.maskPhone(PHONE), '+972•••••4567');
});

test('team notices keep people\'s text plain and never throw', async () => {
  assert.equal(plain('<!channel> a & b'), '&lt;!channel&gt; a &amp; b');
  assert.equal(await sendTeamNotice('hi', { webhookUrl: '' }), 'skipped');
  assert.equal(await sendTeamNotice('hi', { webhookUrl: 'https://example.invalid/x', fetchImpl: async () => ({ ok: true }) }), 'sent');
  assert.equal(await sendTeamNotice('hi', { webhookUrl: 'https://example.invalid/x', fetchImpl: async () => ({ ok: false, status: 500 }) }), 'failed');
  assert.equal(await sendTeamNotice('hi', { webhookUrl: 'https://example.invalid/x', fetchImpl: async () => { throw new Error('down'); } }), 'failed');
});

// ── Who holds the number ────────────────────────────────────────────────────────────

test('a number nobody else holds is free, and the person\'s own number is not "taken"', async () => {
  const deps = world();
  assert.deepEqual(await svc.findPhoneOwner('+972509999999', { userId: NEW_LOGIN, userCode: 'NEWONE' }, deps), { taken: false });
  assert.deepEqual(await svc.findPhoneOwner(PHONE, { userId: OLD_LOGIN, userCode: 'OLDONE' }, deps), { taken: false });
});

test('a WhatsApp-only account is found as an owner without a login', async () => {
  const found = await svc.findPhoneOwner(PHONE, { userId: NEW_LOGIN, userCode: 'NEWONE' }, world());
  assert.equal(found.taken, true);
  assert.equal(found.owner.userCode, 'OLDONE');
  assert.equal(found.owner.loginUserId, null);
});

test('an account with a login is found with it, also when the number is saved only on the chat side', async () => {
  const withPhone = await svc.findPhoneOwner(PHONE, { userId: NEW_LOGIN, userCode: 'NEWONE' }, world({ ownerLogin: true }));
  assert.equal(withPhone.owner.loginUserId, OLD_LOGIN);
  const deps = world({ ownerLogin: true });
  deps.clientDB.tables.clients[1].phone = null;
  const chatOnly = await svc.findPhoneOwner(PHONE, { userId: NEW_LOGIN, userCode: 'NEWONE' }, deps);
  assert.equal(chatOnly.owner.loginUserId, OLD_LOGIN);
});

test('two accounts on one number are reported as unclear', async () => {
  const deps = world();
  deps.adminDB.tables.chat_users.push({ id: 3, user_code: 'THIRD1', phone_number: PHONE });
  assert.deepEqual(await svc.findPhoneOwner(PHONE, { userId: NEW_LOGIN, userCode: 'NEWONE' }, deps), { taken: true, ambiguous: true });
});

// ── Starting ────────────────────────────────────────────────────────────────────────

test('starting stores only a hash of the code and answers with the link', async () => {
  const deps = world();
  const out = await start(deps);
  const [row] = deps.adminDB.tables.phone_claims;
  const code = /BC-([A-Z2-9]{8})$/.exec(out.message)[1];
  assert.equal(row.code_hash, svc.hashCode(code));
  assert.ok(!JSON.stringify(row).includes(code));
  assert.deepEqual(
    { user: row.auth_user_id, account: row.claimant_user_code, phone: row.phone, lang: row.lang, status: row.status },
    { user: NEW_LOGIN, account: 'NEWONE', phone: PHONE, lang: 'he', status: 'pending' }
  );
  assert.equal(out.expiresAt, after(svc.CLAIM_TTL_MS).toISOString());
  assert.ok(out.link.startsWith('https://wa.me/972550000000?text='));
});

test('starting is refused when it is off, the number is bad, or the number is free', async () => {
  await assert.rejects(start(world(), { env: {} }), { status: 503, code: 'CLAIM_OFF' });
  await assert.rejects(start(world(), { phone: '0501234567' }), { status: 400, code: 'BAD_PHONE' });
  await assert.rejects(start(world(), { phone: '+972509999999' }), { status: 409, code: 'NOT_TAKEN' });
  await assert.rejects(start(world(), { userId: null }), { status: 401, code: 'NO_USER' });
});

test('a new try cancels the one before it, and tries are limited per hour', async () => {
  const deps = world();
  for (let i = 0; i < svc.MAX_CLAIMS_PER_HOUR; i += 1) await start(deps, { now: after(i * MIN) });
  const rows = deps.adminDB.tables.phone_claims;
  assert.equal(rows.filter((row) => row.status === 'pending').length, 1);
  assert.equal(rows.filter((row) => row.status === 'cancelled').length, svc.MAX_CLAIMS_PER_HOUR - 1);
  await assert.rejects(start(deps, { now: after(10 * MIN) }), { status: 429, code: 'TOO_MANY' });
  await start(deps, { now: after(65 * MIN) });
});

// ── Status ──────────────────────────────────────────────────────────────────────────

test('status follows the claim: none, pending, wrong number, verified, expired', async () => {
  const deps = world();
  assert.deepEqual(await svc.claimStatus({ userId: NEW_LOGIN, now: T0 }, deps), { status: 'none' });
  await start(deps);
  assert.equal((await svc.claimStatus({ userId: NEW_LOGIN, now: after(MIN) }, deps)).status, 'pending');
  deps.adminDB.tables.phone_claims[0].wrong_number_tries = 1;
  assert.equal((await svc.claimStatus({ userId: NEW_LOGIN, now: after(MIN) }, deps)).wrongNumber, true);
  assert.deepEqual(await svc.claimStatus({ userId: NEW_LOGIN, now: after(11 * MIN) }, deps), { status: 'expired' });
  assert.equal(deps.adminDB.tables.phone_claims[0].status, 'expired');

  await start(deps, { now: after(12 * MIN) });
  verify(deps, after(13 * MIN));
  assert.equal((await svc.claimStatus({ userId: NEW_LOGIN, now: after(14 * MIN) }, deps)).status, 'verified');
});

// ── Finishing ───────────────────────────────────────────────────────────────────────

test('nothing is connected before the number is confirmed', async () => {
  const deps = world();
  await assert.rejects(complete(deps), { status: 404, code: 'NO_CLAIM' });
  await start(deps);
  await assert.rejects(complete(deps), { status: 409, code: 'NOT_VERIFIED' });
  assert.equal(deps.clientDB.tables.clients[0].user_code, 'NEWONE');
});

test('a confirmed number connects the login to the old account and removes the empty one', async () => {
  const deps = world();
  const notes = [];
  await start(deps);
  verify(deps);
  assert.deepEqual(await complete(deps, {}, notes), { outcome: 'attached' });

  const [login] = deps.clientDB.tables.clients;
  assert.deepEqual(
    { code: login.user_code, phone: login.phone, coach: login.provider_id },
    { code: 'OLDONE', phone: PHONE, coach: COACH }
  );
  const chat = deps.adminDB.tables.chat_users;
  assert.deepEqual(chat.map((row) => row.user_code), ['OLDONE']);
  assert.deepEqual(
    { email: chat[0].email, token: chat[0].push_token, platform: chat[0].push_platform, draft: chat[0].onboarding_data },
    { email: 'new@example.com', token: 'tok', platform: 'ios', draft: null }
  );
  assert.deepEqual(deps.adminDB.tables.signup_attributions, [{ user_code: 'OLDONE', source: 'ad' }]);
  assert.deepEqual(deps.adminDB.tables.engagement_snapshots, [{ user_code: 'OLDONE' }]);
  const [claim] = deps.adminDB.tables.phone_claims;
  assert.deepEqual({ status: claim.status, outcome: claim.outcome }, { status: 'completed', outcome: 'attached' });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /OLDONE/);
  assert.ok(!notes[0].includes(PHONE));

  // Asking again changes nothing and gives the same answer.
  assert.deepEqual(await complete(deps, { userCode: 'OLDONE' }, notes), { outcome: 'attached' });
  assert.equal(notes.length, 1);
});

test('answers given in the app are kept when the old account never finished sign-up', async () => {
  const deps = world();
  deps.adminDB.tables.chat_users[0].onboarding_done = false;
  await start(deps);
  verify(deps);
  await complete(deps);
  assert.deepEqual(deps.adminDB.tables.chat_users[0].onboarding_data, { step: 3 });
});

test('an account that already has its own sign-in is never taken over: the person gets a hint', async () => {
  const users = { [OLD_LOGIN]: { email: 'dana.levi@gmail.com', app_metadata: { provider: 'google' } } };
  const deps = world({ ownerLogin: true, users });
  await start(deps);
  verify(deps);
  const out = await complete(deps);
  assert.deepEqual(out, { outcome: 'has_login', hint: { method: 'google', email: 'd•••@gmail.com' } });
  assert.equal(deps.clientDB.tables.clients[0].user_code, 'NEWONE');
  assert.equal(deps.adminDB.tables.chat_users.length, 2);
  assert.deepEqual(await complete(deps), out);
});

test('an Apple "hide my email" address is not shown as a hint', async () => {
  const users = { [OLD_LOGIN]: { email: 'abc123@privaterelay.appleid.com', app_metadata: { provider: 'apple' } } };
  const deps = world({ ownerLogin: true, users });
  await start(deps);
  verify(deps);
  assert.deepEqual((await complete(deps)).hint, { method: 'apple', email: null });
});

test('a new account that already holds something goes to the team, not to an automatic merge', async () => {
  const cases = [
    { newAccount: { onboarding_completed: true } },
    { newAccount: { subscription_status: 'active' } },
    { chat: { food_logs: [{ user_id: 2 }] } },
    { chat: { chat_conversations: [{ user_id: 2 }] } },
    { chat: { weight_logs: [{ user_code: 'NEWONE' }] } },
    { chat: { code_redemptions: [{ user_id: NEW_LOGIN }] } },
    { clients: { client_meal_plans: [{ user_code: 'NEWONE' }] } },
    { clients: { stripe_subscriptions: [{ user_id: NEW_LOGIN }] } },
    { failing: ['select:training_logs'] },
  ];
  for (const setup of cases) {
    const deps = world(setup);
    const notes = [];
    await start(deps);
    verify(deps);
    assert.deepEqual(await complete(deps, {}, notes), { outcome: 'needs_support' }, JSON.stringify(setup));
    assert.equal(deps.clientDB.tables.clients[0].user_code, 'NEWONE');
    assert.equal(deps.adminDB.tables.chat_users.length, 2);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /NEWONE/);
    assert.match(notes[0], /OLDONE/);
    assert.ok(!notes[0].includes(PHONE));
  }
});

test('an unclear owner, or a login that changed accounts on the way, goes to the team', async () => {
  const twoOwners = world();
  twoOwners.adminDB.tables.chat_users.push({ id: 3, user_code: 'THIRD1', phone_number: PHONE });
  await start(twoOwners);
  verify(twoOwners);
  assert.deepEqual(await complete(twoOwners), { outcome: 'needs_support' });

  const moved = world();
  await start(moved);
  verify(moved);
  assert.deepEqual(await complete(moved, { userCode: 'OTHER1' }), { outcome: 'needs_support' });
  assert.equal(moved.clientDB.tables.clients[0].user_code, 'NEWONE');
});

test('a number that became free in the meantime is simply free', async () => {
  const deps = world();
  await start(deps);
  verify(deps);
  deps.adminDB.tables.chat_users[0].whatsapp_number = null;
  assert.deepEqual(await complete(deps), { outcome: 'free' });
});

test('a confirmation that sat too long has to be done again', async () => {
  const deps = world();
  await start(deps);
  verify(deps);
  await assert.rejects(complete(deps, { now: after(45 * MIN) }), { status: 410, code: 'EXPIRED' });
  assert.equal(deps.clientDB.tables.clients[0].user_code, 'NEWONE');
});

test('if removing the empty account fails, the person is still connected and the team is told', async () => {
  const deps = world({ failing: ['delete:chat_users'] });
  const notes = [];
  await start(deps);
  verify(deps);
  assert.deepEqual(await complete(deps, {}, notes), { outcome: 'attached' });
  assert.equal(deps.clientDB.tables.clients[0].user_code, 'OLDONE');
  assert.match(notes[0], /could NOT be removed/);
});

test('if the login cannot be moved, nothing else is touched', async () => {
  const deps = world({ failing: ['update:clients'] });
  await start(deps);
  verify(deps);
  await assert.rejects(complete(deps));
  assert.equal(deps.adminDB.tables.chat_users.length, 2);
  assert.equal(deps.adminDB.tables.phone_claims[0].status, 'verified');
});

// ── Asking the team ─────────────────────────────────────────────────────────────────

test('"ask the team" tells the team once, without the full number', async () => {
  const deps = world();
  const notes = [];
  const opts = { notify: async (text) => { notes.push(text); return 'sent'; }, take: svc.createHelpLimiter({ max: 1 }) };
  const ask = () => svc.requestHelp({ userId: NEW_LOGIN, userCode: 'NEWONE', phone: PHONE }, deps, opts);
  assert.deepEqual(await ask(), { sent: true });
  assert.deepEqual(await ask(), { sent: true });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /NEWONE/);
  assert.match(notes[0], /OLDONE/);
  assert.match(notes[0], /Team → Merge accounts \(new NEWONE → old OLDONE\)/);
  assert.ok(!notes[0].includes(PHONE));
});

test('"ask the team" says so when the notice could not go out, and refuses a free number', async () => {
  const deps = world();
  const failed = await svc.requestHelp({ userId: NEW_LOGIN, userCode: 'NEWONE', phone: PHONE }, deps, { notify: async () => 'skipped' });
  assert.deepEqual(failed, { sent: false });
  await assert.rejects(
    svc.requestHelp({ userId: NEW_LOGIN, userCode: 'NEWONE', phone: '+972509999999' }, deps, { notify: async () => 'sent' }),
    { status: 409, code: 'NOT_TAKEN' }
  );
});

test('the help limiter opens again after its window', () => {
  let at = 0;
  const take = svc.createHelpLimiter({ windowMs: 1000, max: 2, now: () => at });
  assert.deepEqual([take('a'), take('a'), take('a'), take('b')], [true, true, false, true]);
  at = 1000;
  assert.equal(take('a'), true);
});
