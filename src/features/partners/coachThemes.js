// Accent themes a coach can pick for their clients. The same seven ids are known to the
// Clients API, the dietitian portal and the app; an unknown id falls back to green.
// Each theme changes two things only: the accent and the text drawn on it.
//
//   fill / onFill   buttons (bright fill, dark label), the same in light and dark
//   textLight       accent used as text or outline on the light site
//   textDark        the same on the dark site
export const COACH_THEMES = {
  green: null, // the site's own palette, untouched
  teal: { fill: '#3DD6B0', onFill: '#04201A', textLight: '#12775F', textDark: '#3DD6B0' },
  indigo: { fill: '#9A9CF7', onFill: '#0D0E33', textLight: '#4347C4', textDark: '#9A9CF7' },
  violet: { fill: '#B79BF2', onFill: '#170B33', textLight: '#5E3BB3', textDark: '#B79BF2' },
  plum: { fill: '#D48AE8', onFill: '#260A30', textLight: '#8A2FA6', textDark: '#D48AE8' },
  orchid: { fill: '#EE7FC0', onFill: '#2E0720', textLight: '#AD2B7A', textDark: '#EE7FC0' },
  slate: { fill: '#B8C4CC', onFill: '#101619', textLight: '#44545E', textDark: '#B8C4CC' },
};

/** CSS variables for a wrapper element; an empty object keeps the site's own colours. */
export function coachThemeVars(themeId, isDarkMode) {
  const theme = Object.prototype.hasOwnProperty.call(COACH_THEMES, themeId) ? COACH_THEMES[themeId] : null;
  if (!theme) return {};
  return {
    '--bc-accent': theme.fill,
    '--bc-on-accent': theme.onFill,
    '--bc-accent-text': isDarkMode ? theme.textDark : theme.textLight,
  };
}
