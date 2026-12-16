// Which invite code a client joined with, and how they arrived (table signup_attributions,
// server/sql/signup_attributions.sql). Written when a client is attached to a coach: email
// signup, Apple/Google signup and the onboarding "Got a code?" step.
//
// Recording never blocks or fails a signup: every problem is logged and swallowed, and the
// table not existing yet (SQL not run) is silent.
//
// Links carry the source as a label: https://betterchoice.one/signup#c=CODE&s=LABEL
//   label starts with "qr"  -> source "qr"   (QR downloads add s=qr or s=qr-<name>)
//   any other / no label    -> source "link"
//   the client typed it     -> source "typed"
// The label itself is kept as the campaign, so a partner can compare placements.

const { normalizeInviteCode, findDietitianByCode, loadDietitianSettings } = require('./dietitian-invite');
const { APP_SIGNUP_MANAGER_ID } = require('../utils/constants');

const TABLE = 'signup_attributions';
const SOURCES = new Set(['qr', 'link', 'typed']);
const PLATFORMS = new Set(['ios', 'android', 'web']);
const CAMPAIGN_MAX = 40;
const OLD_LINK_CAMPAIGN = 'old-link';

function tableMissing(error) {
  const code = error?.code;
  const message = String(error?.message || '');
  return code === '42P01' || code === 'PGRST205' || /does not exist|schema cache/i.test(message);
}

/** "QR Wall!" -> "qr-wall"; null when nothing usable is left. */
function normalizeCampaign(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, CAMPAIGN_MAX);
  return value || null;
}

/** The stored source: what the app said when it is valid, else derived from the label. */
function normalizeSource(rawSource, campaign) {
  const source = typeof rawSource === 'string' ? rawSource.trim().toLowerCase() : '';
  if (source === 'typed') return 'typed';
  if (campaign && campaign.startsWith('qr')) return 'qr';
  if (SOURCES.has(source)) return source;
  return 'link';
}

function normalizePlatform(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (PLATFORMS.has(value)) return value;
  if (value === 'app') return null; // the app's generic value; the OS is not known
  return null;
}

async function companyOf(profileId, adminDB) {
  if (!profileId) return null;
  const { data } = await adminDB.from('profiles').select('company_id').eq('id', profileId).maybeSingle();
  return data?.company_id || null;
}

async function save(row, adminDB) {
  const { data: existing, error: readError } = await adminDB
    .from(TABLE)
    .select('id')
    .eq('user_code', row.user_code)
    .maybeSingle();
  if (readError) {
    if (!tableMissing(readError)) console.warn('signup attribution read failed', readError.message);
    return false;
  }
  const result = existing
    ? await adminDB.from(TABLE).update(row).eq('user_code', row.user_code)
    : await adminDB.from(TABLE).insert([row]);
  if (result.error) {
    if (!tableMissing(result.error)) console.warn('signup attribution write failed', result.error.message);
    return false;
  }
  return true;
}

/**
 * Record that `userCode` joined with invite code `code`. Returns true when a row was written.
 * `ownerProfileId` is checked against the code's owner when given, so a row is never written
 * for a code that did not actually decide the client's coach.
 */
async function recordCodeSignup({ userCode, code, source, campaign, platform, ownerProfileId }, { adminDB, now = () => new Date() } = {}) {
  try {
    const client = typeof userCode === 'string' ? userCode.trim() : '';
    const normalized = normalizeInviteCode(code);
    if (!adminDB || !client || !normalized) return false;
    const settings = await findDietitianByCode(normalized, { adminDB });
    if (!settings) return false;
    if (ownerProfileId && settings.profile_id !== ownerProfileId) return false;
    const label = normalizeCampaign(campaign);
    return await save({
      user_code: client,
      code: normalized,
      profile_id: settings.profile_id,
      company_id: await companyOf(settings.profile_id, adminDB),
      source: normalizeSource(source, label),
      campaign: label,
      platform: normalizePlatform(platform),
      created_at: now().toISOString(),
    }, adminDB);
  } catch (error) {
    console.warn('signup attribution skipped', error?.message || error);
    return false;
  }
}

/**
 * Record a signup through an old #d= manager link: counted under that manager's own invite
 * code, as a link with the campaign "old-link". Nothing is written when the manager has no code.
 *
 * The app sends its built-in manager for every signup that used no link and no code. That is
 * not a link, so it is not recorded, unless a real link id came with it.
 */
async function recordOldLinkSignup({ userCode, managerId, linkId, platform }, { adminDB, now = () => new Date() } = {}) {
  try {
    const client = typeof userCode === 'string' ? userCode.trim() : '';
    if (!adminDB || !client || !managerId) return false;
    if (managerId === APP_SIGNUP_MANAGER_ID && !linkId) return false;
    const settings = await loadDietitianSettings(managerId, { adminDB });
    if (!settings?.invite_code) return false;
    return await save({
      user_code: client,
      code: settings.invite_code,
      profile_id: managerId,
      company_id: await companyOf(managerId, adminDB),
      source: 'link',
      campaign: OLD_LINK_CAMPAIGN,
      platform: normalizePlatform(platform),
      created_at: now().toISOString(),
    }, adminDB);
  } catch (error) {
    console.warn('signup attribution (old link) skipped', error?.message || error);
    return false;
  }
}

module.exports = {
  TABLE,
  OLD_LINK_CAMPAIGN,
  normalizeCampaign,
  normalizeSource,
  normalizePlatform,
  recordCodeSignup,
  recordOldLinkSignup,
};
