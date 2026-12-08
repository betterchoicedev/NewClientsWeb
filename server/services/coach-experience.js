// The look a coach chose for their clients (dietitian_settings.experience, Chat DB), and
// from phase 2 how their clients reach them and whether reminders carry their name.
// The coach edits it in the dietitian portal; this API only reads it and hands the app and
// the website a small, validated object. Unknown or missing values fall back to the defaults,
// so a client always gets a usable look. A coach who never saved one changes nothing: the
// default accent and no coach header.

const THEME_IDS = ['green', 'teal', 'indigo', 'violet', 'plum', 'orchid', 'slate'];
const HEADER_STYLES = ['photo', 'logo', 'none'];
const DEFAULT_THEME = 'green';
const DEFAULT_HEADER = 'none';
const MAX_URL_LENGTH = 500;

function httpsUrl(value) {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  return url.length <= MAX_URL_LENGTH && /^https:\/\/\S+$/.test(url) ? url : null;
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// { theme, header, logoUrl } for a settings row. The coach's own logo wins over the company's.
function toPublicExperience(settings, { fallbackLogoUrl = null } = {}) {
  const raw = plainObject(settings?.experience);
  return {
    theme: THEME_IDS.includes(raw.theme) ? raw.theme : DEFAULT_THEME,
    header: HEADER_STYLES.includes(raw.header) ? raw.header : DEFAULT_HEADER,
    logoUrl: httpsUrl(raw.logo_url) || fallbackLogoUrl || null,
  };
}

// ---- Voice (phase 2): only for the coach's own signed-in clients, never on the public page ----

// "+972501234567": a + and 8 to 15 digits, as the portal stores it.
function whatsappNumber(value) {
  return typeof value === 'string' && /^\+[1-9]\d{7,14}$/.test(value) ? value : null;
}

// { whatsapp, bookingUrl } when the coach gave a way to reach them, otherwise null.
function toCoachContact(settings) {
  const raw = plainObject(settings?.experience);
  const whatsapp = whatsappNumber(raw.whatsapp);
  const bookingUrl = httpsUrl(raw.booking_url);
  return whatsapp || bookingUrl ? { whatsapp, bookingUrl } : null;
}

// The name the app signs reminders with, when the coach asked for it and has a name.
function toSignature(settings, { fallbackName = null } = {}) {
  const raw = plainObject(settings?.experience);
  if (raw.sign !== true) return null;
  const name = [settings?.display_name, fallbackName].find((value) => typeof value === 'string' && value.trim());
  return name ? name.trim().slice(0, 80) : null;
}

module.exports = {
  THEME_IDS, HEADER_STYLES, DEFAULT_THEME, DEFAULT_HEADER, httpsUrl, toPublicExperience, toCoachContact, toSignature,
};
