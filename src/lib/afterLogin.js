// Where to go after signing in. Kept in this tab, because Google sign-in leaves the site and comes
// back on another page. Only known pages: an address from outside is never followed.
const KEY = 'bc_after_login';
const HOME = '/account';
const PAGES = new Set(['/account', '/plans']);
// Back from paying, signed out on the way: the payment still has to be confirmed.
const PAID = /^\/plans\?session_id=cs_[A-Za-z0-9_]{1,200}$/;
const known = (path) => PAGES.has(path) || PAID.test(path || '');

export function rememberAfterLogin(from) {
  // Back from a payment page they closed: the plans.
  const path = from === '/plans?checkout=cancel' ? '/plans' : from;
  try {
    if (known(path) && path !== HOME) sessionStorage.setItem(KEY, path);
    else sessionStorage.removeItem(KEY);
  } catch {
    // Storage is blocked: they land on the account page, which links to the plans.
  }
}

export function afterLoginPath() {
  try {
    const path = sessionStorage.getItem(KEY);
    return known(path) ? path : HOME;
  } catch {
    return HOME;
  }
}
