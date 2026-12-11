// Run: node --test server/tests/coachExperience.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  THEME_IDS, SURFACE_IDS, COLOUR_PAIRS, HEADER_STYLES, httpsUrl, toPublicExperience, toCoachContact, toSignature,
} = require('../services/coach-experience');
const { findDietitianByCode, loadDietitianSettings, toPublicInvite, toPublicDietitian } = require('../services/dietitian-invite');

const LOGO = 'https://cdn.example/coach-logo.png';
const COMPANY_LOGO = 'https://cdn.example/company-logo.png';

test('a coach with no saved look gets the defaults and the company logo', () => {
  for (const settings of [null, {}, { experience: null }, { experience: {} }, { experience: [] }, { experience: 'x' }]) {
    assert.deepEqual(toPublicExperience(settings, { fallbackLogoUrl: COMPANY_LOGO }), { theme: 'green', surface: 'forest', header: 'none', logoUrl: COMPANY_LOGO });
  }
  assert.deepEqual(toPublicExperience({}), { theme: 'green', surface: 'forest', header: 'none', logoUrl: null });
});

test('a background is served only with a main colour it is offered with', () => {
  assert.deepEqual(SURFACE_IDS, ['forest', 'graphite', 'midnight', 'lagoon', 'aubergine', 'wine', 'cocoa']);
  assert.deepEqual(Object.keys(COLOUR_PAIRS), THEME_IDS);
  let pairs = 0;
  for (const theme of THEME_IDS) {
    const offered = COLOUR_PAIRS[theme];
    pairs += offered.length;
    assert.equal(new Set(offered).size, offered.length);
    assert.ok(offered.includes('forest'), 'the default background goes with every main colour');
    for (const surface of SURFACE_IDS) {
      const served = toPublicExperience({ experience: { theme, surface } }).surface;
      assert.equal(served, offered.includes(surface) ? surface : 'forest', theme + ' + ' + surface);
    }
  }
  assert.equal(pairs, 29);
  // A look saved before backgrounds existed, and anything that is not a known id.
  assert.equal(toPublicExperience({ experience: { theme: 'plum' } }).surface, 'forest');
  for (const bad of ['navy', 'WINE', '', 7, null, ['wine'], { id: 'wine' }, 'toString', '__proto__']) {
    assert.equal(toPublicExperience({ experience: { theme: 'plum', surface: bad } }).surface, 'forest');
  }
  // An unknown main colour falls back first; the background then has to go with the default.
  assert.deepEqual(
    toPublicExperience({ experience: { theme: 'amber', surface: 'wine' } }),
    { theme: 'green', surface: 'forest', header: 'none', logoUrl: null },
  );
});

test('every known theme and header style passes through; anything else falls back', () => {
  assert.deepEqual(THEME_IDS, ['green', 'teal', 'indigo', 'violet', 'plum', 'orchid', 'slate']);
  for (const theme of THEME_IDS) assert.equal(toPublicExperience({ experience: { theme } }).theme, theme);
  for (const header of HEADER_STYLES) assert.equal(toPublicExperience({ experience: { header } }).header, header);
  for (const bad of ['amber', 'GREEN', '', 7, null, { id: 'teal' }, '#ff0000', 'teal;']) {
    assert.equal(toPublicExperience({ experience: { theme: bad } }).theme, 'green');
    assert.equal(toPublicExperience({ experience: { header: bad } }).header, 'none');
  }
});

test("the coach's own logo wins over the company's, and only https links are served", () => {
  assert.equal(toPublicExperience({ experience: { logo_url: LOGO } }, { fallbackLogoUrl: COMPANY_LOGO }).logoUrl, LOGO);
  for (const bad of ['http://cdn.example/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'https://a b', `https://x/${'a'.repeat(600)}`, 5, null]) {
    assert.equal(httpsUrl(bad), null);
    assert.equal(toPublicExperience({ experience: { logo_url: bad } }, { fallbackLogoUrl: COMPANY_LOGO }).logoUrl, COMPANY_LOGO);
  }
  assert.equal(httpsUrl(`  ${LOGO} `), LOGO);
});

test('the invite and the "my dietitian" card both carry the look, and nothing else from the row', () => {
  const settings = {
    invite_code: 'DANA', display_name: 'Dana', title: null, photo_url: null, welcome_message: 'Hi',
    experience: { theme: 'orchid', surface: 'wine', header: 'logo', logo_url: LOGO, internal_note: 'do not serve' },
    experience_draft: { theme: 'slate' },
  };
  const args = { settings, profileName: 'Dana P', companyName: 'Gym', companyConfig: { ui: { branding: { logoUrl: COMPANY_LOGO } } } };
  const look = { theme: 'orchid', surface: 'wine', header: 'logo', logoUrl: LOGO };
  assert.deepEqual(toPublicInvite(args).experience, look);
  assert.deepEqual(toPublicDietitian(args).experience, look);
  assert.deepEqual(toPublicInvite(args).company, { name: 'Gym', logoUrl: COMPANY_LOGO }, 'the company logo is unchanged');
  assert.equal(JSON.stringify(toPublicInvite(args)).includes('do not serve'), false);
  assert.equal(JSON.stringify(toPublicDietitian(args)).includes('slate'), false, 'a draft is never served');
});

// A database where the look column has not been added yet: asking for it fails the way Postgres does.
function dbWithoutLookColumn(row) {
  const asked = [];
  return {
    asked,
    from: () => ({
      select: (columns) => ({
        eq: () => ({
          maybeSingle: async () => {
            asked.push(columns);
            if (/\bexperience\b/.test(columns)) return { data: null, error: { code: '42703', message: 'column dietitian_settings.experience does not exist' } };
            return { data: { ...row }, error: null };
          },
        }),
      }),
    }),
  };
}

test('settings still load when the look column is not in the database yet', async () => {
  const row = { profile_id: 'p1', invite_code: 'DANA', display_name: 'Dana', is_active: true };
  const db = dbWithoutLookColumn(row);
  assert.deepEqual(await findDietitianByCode('dana', { adminDB: db }), row);
  assert.deepEqual(await loadDietitianSettings('p1', { adminDB: db }), row);
  assert.equal(db.asked.length, 4, 'each read tries with the column, then without');
  assert.deepEqual(toPublicExperience(row), { theme: 'green', surface: 'forest', header: 'none', logoUrl: null });
});

test('any other database error still returns no settings', async () => {
  const db = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { code: '57014', message: 'timeout' } }) }) }) }) };
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await findDietitianByCode('DANA', { adminDB: db }), null);
  } finally {
    console.warn = warn;
  }
});

// ── Voice (phase 2) ──────────────────────────────────────────────────────────

test('contact details: only a well-formed number and an https link, else nothing', () => {
  assert.equal(toCoachContact(null), null);
  assert.equal(toCoachContact({ experience: { theme: 'teal' } }), null);
  assert.deepEqual(toCoachContact({ experience: { whatsapp: '+972501234567' } }), { whatsapp: '+972501234567', bookingUrl: null });
  assert.deepEqual(
    toCoachContact({ experience: { whatsapp: '+972501234567', booking_url: 'https://cal.example/dana' } }),
    { whatsapp: '+972501234567', bookingUrl: 'https://cal.example/dana' },
  );
  for (const bad of ['0501234567', '+0501234567', '+97250', 'wa.me/972501234567', 972501234567, null]) {
    assert.equal(toCoachContact({ experience: { whatsapp: bad } }), null, String(bad));
  }
  assert.equal(toCoachContact({ experience: { booking_url: 'javascript:alert(1)' } }), null);
});

test('the signature is the coach name, only when the coach switched it on', () => {
  assert.equal(toSignature({ display_name: 'Dana', experience: {} }), null);
  assert.equal(toSignature({ display_name: 'Dana', experience: { sign: 'yes' } }), null);
  assert.equal(toSignature({ display_name: ' Dana Levi ', experience: { sign: true } }), 'Dana Levi');
  assert.equal(toSignature({ display_name: null, experience: { sign: true } }, { fallbackName: 'Dana P' }), 'Dana P');
  assert.equal(toSignature({ display_name: '  ', experience: { sign: true } }), null);
});

test('the public invite never carries contact details or the signature', () => {
  const settings = {
    invite_code: 'DANA', display_name: 'Dana', experience: { theme: 'teal', whatsapp: '+972501234567', booking_url: 'https://cal.example/d', sign: true },
  };
  const invite = toPublicInvite({ settings, profileName: 'Dana', companyName: 'Clinic', companyConfig: null });
  assert.equal(JSON.stringify(invite).includes('972501234567'), false);
  assert.equal(JSON.stringify(invite).includes('cal.example'), false);
  const mine = toPublicDietitian({ settings, profileName: 'Dana', companyName: 'Clinic', companyConfig: null });
  assert.deepEqual(mine.contact, { whatsapp: '+972501234567', bookingUrl: 'https://cal.example/d' });
  assert.equal(mine.signature, 'Dana');
});
