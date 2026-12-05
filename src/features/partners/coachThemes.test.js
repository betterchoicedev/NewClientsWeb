import { COACH_THEMES, coachThemeVars } from './coachThemes';

const luminance = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// The site's own surfaces (src/index.css, .theme-warm and its dark variant).
const LIGHT_SURFACE = '#FFFFFF';
const DARK_SURFACE = '#201C17';

test('the seven theme ids, in the shared order', () => {
  expect(Object.keys(COACH_THEMES)).toEqual(['green', 'teal', 'indigo', 'violet', 'plum', 'orchid', 'slate']);
});

test('green, an unknown id and a missing id keep the site colours', () => {
  for (const id of ['green', 'amber', '', undefined, null, 'constructor', '__proto__']) {
    expect(coachThemeVars(id, false)).toEqual({});
    expect(coachThemeVars(id, true)).toEqual({});
  }
});

test('a theme sets the accent, the label on it and the accent text for the current mode', () => {
  expect(coachThemeVars('orchid', false)).toEqual({ '--bc-accent': '#EE7FC0', '--bc-on-accent': '#2E0720', '--bc-accent-text': '#AD2B7A' });
  expect(coachThemeVars('orchid', true)['--bc-accent-text']).toBe('#EE7FC0');
});

test('every theme is readable: button labels and accent text', () => {
  for (const [id, theme] of Object.entries(COACH_THEMES)) {
    if (!theme) continue;
    expect([id, contrast(theme.fill, theme.onFill) >= 4.5]).toEqual([id, true]);
    expect([id, contrast(theme.textLight, LIGHT_SURFACE) >= 4.5]).toEqual([id, true]);
    expect([id, contrast(theme.textDark, DARK_SURFACE) >= 4.5]).toEqual([id, true]);
  }
});
