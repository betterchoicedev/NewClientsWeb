// The app opens Terms and Privacy with ?from=app. A page opened that way must not lead on to a
// payment, so its links stay on the plain pages.
export const isFromApp = () => new URLSearchParams(window.location.search).get('from') === 'app';

export const keepFromApp = (path) => (isFromApp() ? `${path}?from=app` : path);
