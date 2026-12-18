// Run: node --test tests/signupAttribution.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TABLE,
  normalizeCampaign,
  normalizeSource,
  normalizePlatform,
  recordCodeSignup,
  recordOldLinkSignup,
} = require('../services/signup-attribution');
const { claimInviteCode } = require('../modules/invite/invite.service');

// ── In-memory Supabase stand-in (same shape as dietitianInvite.test.js) ────────────

function fakeDB(tables, { missing = [], failWrites = [] } = {}) {
  const from = (table) => {
    const q = { op: 'select', filters: [], payload: null };
    const rows = () => (tables[table] ||= []);
    const run = () => {
      if (missing.includes(table)) return { data: null, error: { code: '42P01', message: `relation "${table}" does not exist` } };
      if (q.op !== 'select' && failWrites.includes(table)) return { data: null, error: { code: 'XX000', message: 'write failed' } };
      if (q.op === 'insert') {
        rows().push(...q.payload.map((r) => ({ ...r })));
        return { data: null, error: null };
      }
      const hit = rows().filter((row) => q.filters.every((f) => f(row)));
      if (q.op === 'update') {
        hit.forEach((r) => Object.assign(r, q.payload));
        return { data: null, error: null };
      }
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const b = {
      select() { return b; },
      update(patch) { q.op = 'update'; q.payload = patch; return b; },
      insert(list) { q.op = 'insert'; q.payload = list; return b; },
      eq(col, val) { q.filters.push((r) => r[col] === val); return b; },
      limit() { return b; },
      async maybeSingle() { const { data, error } = run(); return { data: data?.[0] || null, error }; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return b;
  };
  return { from, tables };
}

const DANA = '11111111-1111-4111-8111-111111111111';
const RON = '33333333-3333-4333-8333-333333333333';
const GYM = '22222222-2222-4222-8222-222222222222';
const NOW = () => new Date('2026-12-01T10:00:00.000Z');

function chatDB(options) {
  return fakeDB({
    profiles: [
      { id: DANA, name: 'Dana', company_id: GYM, role: 'employee' },
      { id: RON, name: 'Ron', company_id: GYM, role: 'company_manager' },
    ],
    companies: [{ id: GYM, name: "Elad's Gym", config: {} }],
    dietitian_settings: [
      { profile_id: DANA, invite_code: 'DANA', is_active: true },
      { profile_id: RON, invite_code: 'ELADS-GYM', is_active: true },
    ],
    chat_users: [{ user_code: 'ABC123', provider_id: null, subscription_status: null }],
    [TABLE]: [],
  }, options);
}

// ── Labels ─────────────────────────────────────────────────────────────────────────

test('campaign labels are cleaned to a-z, 0-9, dash and underscore', () => {
  assert.equal(normalizeCampaign(' QR Wall! '), 'qr-wall');
  assert.equal(normalizeCampaign('Instagram_Story'), 'instagram_story');
  assert.equal(normalizeCampaign('--a   b--'), 'a-b');
  assert.equal(normalizeCampaign('x'.repeat(60)).length, 40);
  for (const value of ['', '   ', '!!!', null, undefined, 42, {}]) assert.equal(normalizeCampaign(value), null);
});

test('source: typed wins, a qr label means qr, everything else is a link', () => {
  assert.equal(normalizeSource('typed', 'qr-wall'), 'typed');
  assert.equal(normalizeSource('link', 'qr-wall'), 'qr');
  assert.equal(normalizeSource(undefined, 'qr'), 'qr');
  assert.equal(normalizeSource('qr', null), 'qr');
  assert.equal(normalizeSource('link', 'instagram'), 'link');
  assert.equal(normalizeSource(undefined, null), 'link');
  assert.equal(normalizeSource('legacy', null), 'link'); // clients cannot claim to be a backfill row
  assert.equal(normalizeSource('<script>', null), 'link');
});

test('platform is ios, android, web or nothing', () => {
  assert.equal(normalizePlatform('iOS'), 'ios');
  assert.equal(normalizePlatform('android'), 'android');
  assert.equal(normalizePlatform('web'), 'web');
  for (const value of ['app', 'windows', '', null, undefined]) assert.equal(normalizePlatform(value), null);
});

// ── Recording ──────────────────────────────────────────────────────────────────────

test('a code signup writes one row with the owner, company, source and campaign', async () => {
  const db = chatDB();
  const ok = await recordCodeSignup(
    { userCode: 'ABC123', code: ' dana ', source: 'link', campaign: 'QR Wall', platform: 'ios', ownerProfileId: DANA },
    { adminDB: db, now: NOW },
  );
  assert.equal(ok, true);
  assert.deepEqual(db.tables[TABLE], [{
    user_code: 'ABC123', code: 'DANA', profile_id: DANA, company_id: GYM,
    source: 'qr', campaign: 'qr-wall', platform: 'ios', created_at: '2026-12-01T10:00:00.000Z',
  }]);
});

test('recording twice keeps one row per client (the later code replaces it)', async () => {
  const db = chatDB();
  await recordCodeSignup({ userCode: 'ABC123', code: 'DANA', source: 'link' }, { adminDB: db, now: NOW });
  await recordCodeSignup({ userCode: 'ABC123', code: 'ELADS-GYM', source: 'typed' }, { adminDB: db, now: NOW });
  assert.equal(db.tables[TABLE].length, 1);
  assert.equal(db.tables[TABLE][0].code, 'ELADS-GYM');
  assert.equal(db.tables[TABLE][0].profile_id, RON);
  assert.equal(db.tables[TABLE][0].source, 'typed');
});

test('nothing is written for an unknown code, a missing client or a code that did not decide the coach', async () => {
  const db = chatDB();
  assert.equal(await recordCodeSignup({ userCode: 'ABC123', code: 'NOPE' }, { adminDB: db }), false);
  assert.equal(await recordCodeSignup({ userCode: '', code: 'DANA' }, { adminDB: db }), false);
  assert.equal(await recordCodeSignup({ userCode: 'ABC123', code: '!!' }, { adminDB: db }), false);
  assert.equal(await recordCodeSignup({ userCode: 'ABC123', code: 'DANA', ownerProfileId: RON }, { adminDB: db }), false);
  assert.equal(await recordCodeSignup({ userCode: 'ABC123', code: 'DANA' }, { adminDB: null }), false);
  assert.deepEqual(db.tables[TABLE], []);
});

test('an inactive code is not recorded', async () => {
  const db = chatDB();
  db.tables.dietitian_settings[0].is_active = false;
  assert.equal(await recordCodeSignup({ userCode: 'ABC123', code: 'DANA' }, { adminDB: db }), false);
});

test('a missing table or a failed write never throws', async () => {
  const missing = chatDB({ missing: [TABLE] });
  assert.equal(await recordCodeSignup({ userCode: 'ABC123', code: 'DANA' }, { adminDB: missing }), false);
  const failing = chatDB({ failWrites: [TABLE] });
  assert.equal(await recordCodeSignup({ userCode: 'ABC123', code: 'DANA' }, { adminDB: failing }), false);
  const broken = { from() { throw new Error('db down'); } };
  assert.equal(await recordCodeSignup({ userCode: 'ABC123', code: 'DANA' }, { adminDB: broken }), false);
  assert.equal(await recordOldLinkSignup({ userCode: 'ABC123', managerId: RON }, { adminDB: broken }), false);
});

test('an old #d= link counts under the manager code as a link with campaign old-link', async () => {
  const db = chatDB();
  assert.equal(await recordOldLinkSignup({ userCode: 'ABC123', managerId: RON, platform: 'android' }, { adminDB: db, now: NOW }), true);
  assert.deepEqual(db.tables[TABLE], [{
    user_code: 'ABC123', code: 'ELADS-GYM', profile_id: RON, company_id: GYM,
    source: 'link', campaign: 'old-link', platform: 'android', created_at: '2026-12-01T10:00:00.000Z',
  }]);
});

test('a signup with no link and no code is not counted as an old link', async () => {
  const { APP_SIGNUP_MANAGER_ID } = require('../utils/constants');
  const db = chatDB();
  db.tables.dietitian_settings.push({ profile_id: APP_SIGNUP_MANAGER_ID, invite_code: 'APPDEFAULT' });
  assert.equal(await recordOldLinkSignup({ userCode: 'ABC123', managerId: APP_SIGNUP_MANAGER_ID, platform: 'ios' }, { adminDB: db }), false);
  assert.deepEqual(db.tables[TABLE], []);
  // A real link of that same manager (it carries a link id) still counts.
  assert.equal(await recordOldLinkSignup({ userCode: 'ABC123', managerId: APP_SIGNUP_MANAGER_ID, linkId: 'link-1', platform: 'ios' }, { adminDB: db, now: NOW }), true);
  assert.equal(db.tables[TABLE].length, 1);
  assert.equal(db.tables[TABLE][0].campaign, 'old-link');
});

test('an old link whose manager has no code writes nothing', async () => {
  const db = chatDB();
  db.tables.dietitian_settings = [];
  assert.equal(await recordOldLinkSignup({ userCode: 'ABC123', managerId: RON }, { adminDB: db }), false);
  assert.deepEqual(db.tables[TABLE], []);
});

// ── Claim ("Got a code?" in onboarding) ────────────────────────────────────────────

function claimDeps(db, overrides = {}) {
  const clientDB = fakeDB({ clients: [{ user_id: 'auth-1', user_code: 'ABC123', onboarding_completed: false, subscription_status: null }] });
  return {
    clientDB,
    adminDB: db,
    ensureClientAndChatUser: async () => ({ user_code: 'ABC123', onboarding_completed: false, subscription_status: null }),
    ...overrides,
  };
}

test('claiming a code records it as typed by default', async () => {
  const db = chatDB();
  await claimInviteCode('auth-1', 'dana', claimDeps(db));
  assert.equal(db.tables.chat_users[0].provider_id, DANA);
  assert.equal(db.tables[TABLE].length, 1);
  assert.equal(db.tables[TABLE][0].source, 'typed');
  assert.equal(db.tables[TABLE][0].code, 'DANA');
});

test('claiming passes through the source the app reports', async () => {
  const db = chatDB();
  await claimInviteCode('auth-1', 'DANA', claimDeps(db, { attribution: { source: 'link', campaign: 'qr-desk', platform: 'android' } }));
  assert.equal(db.tables[TABLE][0].source, 'qr');
  assert.equal(db.tables[TABLE][0].campaign, 'qr-desk');
  assert.equal(db.tables[TABLE][0].platform, 'android');
});

test('claiming the coach you already have records nothing new', async () => {
  const db = chatDB();
  db.tables.chat_users[0].provider_id = DANA;
  db.tables[TABLE].push({ user_code: 'ABC123', code: 'DANA', profile_id: DANA, company_id: GYM, source: 'qr', campaign: 'qr-wall', platform: 'ios', created_at: 'earlier' });
  await claimInviteCode('auth-1', 'DANA', claimDeps(db));
  assert.equal(db.tables[TABLE].length, 1);
  assert.equal(db.tables[TABLE][0].source, 'qr'); // the signup's own record is kept
});

// ── Public lookup limit ────────────────────────────────────────────────────────────

const { createLookupLimiter } = require('../modules/invite/lookup-limit');

function call(limiter, ip) {
  const res = { statusCode: 200, headers: {}, set(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  let passed = false;
  limiter({ headers: { 'x-forwarded-for': ip } }, res, () => { passed = true; });
  return { passed, res };
}

test('code lookups are limited per caller and reset after the window', () => {
  let at = 1000;
  const limiter = createLookupLimiter({ max: 3, windowMs: 60000, now: () => at });
  assert.equal(call(limiter, '1.1.1.1').passed, true);
  assert.equal(call(limiter, '1.1.1.1').passed, true);
  assert.equal(call(limiter, '1.1.1.1').passed, true);
  const blocked = call(limiter, '1.1.1.1');
  assert.equal(blocked.passed, false);
  assert.equal(blocked.res.statusCode, 429);
  assert.equal(blocked.res.headers['Retry-After'], '60');
  assert.equal(call(limiter, '2.2.2.2').passed, true); // another caller is unaffected
  at += 60000;
  assert.equal(call(limiter, '1.1.1.1').passed, true);
});

// ── Partner badge ──────────────────────────────────────────────────────────────────

const { toPublicPartner } = require('../services/dietitian-invite');
const { getMyPartner } = require('../modules/invite/invite.service');
const { BETTERCHOICE_COMPANY_ID } = require('../utils/constants');

const withLogo = (extra = {}) => ({ ui: { branding: { logoUrl: 'https://cdn.example.test/logo.png', ...extra } } });

test('partner badge: a partner company with a logo, never the house company', () => {
  const house = { houseCompanyId: BETTERCHOICE_COMPANY_ID };
  assert.deepEqual(toPublicPartner({ id: GYM, name: " Elad's Gym ", config: withLogo() }, house), { name: "Elad's Gym", logoUrl: 'https://cdn.example.test/logo.png' });
  assert.equal(toPublicPartner({ id: BETTERCHOICE_COMPANY_ID, name: 'BetterChoice', config: withLogo() }, house), null);
  assert.equal(toPublicPartner({ id: GYM, name: 'No logo', config: {} }, house), null);
  assert.equal(toPublicPartner({ id: GYM, name: 'Http logo', config: { ui: { branding: { logoUrl: 'http://x/logo.png' } } } }, house), null);
  assert.equal(toPublicPartner({ id: GYM, name: 'Off', config: withLogo({ showPartnerBadge: false }) }, house), null);
  assert.equal(toPublicPartner({ id: GYM, name: '', config: withLogo() }, house), null);
  assert.equal(toPublicPartner(null, house), null);
});

test('my partner follows the client coach company', async () => {
  const db = chatDB();
  db.tables.companies[0].config = withLogo();
  db.tables.chat_users[0].provider_id = DANA;
  const clientDB = fakeDB({ clients: [{ user_id: 'auth-1', user_code: 'ABC123' }] });
  assert.deepEqual(await getMyPartner('auth-1', { clientDB, adminDB: db }), { name: "Elad's Gym", logoUrl: 'https://cdn.example.test/logo.png' });
  db.tables.chat_users[0].provider_id = null;
  assert.equal(await getMyPartner('auth-1', { clientDB, adminDB: db }), null);
  assert.equal(await getMyPartner('nobody', { clientDB, adminDB: db }), null);
});
