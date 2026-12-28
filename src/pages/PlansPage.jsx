import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Check, ChevronDown } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';
import { apiFetch } from '../lib/apiClient';
import { rememberAfterLogin } from '../lib/afterLogin';
import AccountShell from '../components/brand/AccountShell';
import { card, field, fieldLabel, focusClass, primaryButton, secondaryButton } from '../components/brand/ui';
import { applyCode } from '../features/plans/applyCode';
import { chargeLine, money, planView } from '../features/plans/planState';
import { savedChoice, saveChoice } from '../features/plans/savedChoice';

const CONFIRM_TRIES = 10;
const CONFIRM_MAX_MS = 40000;
const CONFIRM_WAIT_MS = 2000;
const TIMEOUT_MS = 20000;
const HELP_EMAIL = 'info@betterchoice.live';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const copy = {
  english: {
    title: 'Choose your plan',
    payingFor: 'This plan is for',
    yearly: 'Yearly',
    monthly: 'Monthly',
    // \u200B: at large text sizes the line may break before the slash.
    perYear: (m) => `${m}\u200B/year`,
    perMonth: (m) => `${m}\u200B/month`,
    worksOut: (m) => `Works out to ${m} a month`,
    save: (m) => `Save ${m}`,
    pay: 'Continue to payment',
    opening: 'Opening…',
    haveCode: 'Have a code?',
    codeLabel: 'Code',
    apply: 'Apply',
    checking: 'Checking…',
    codeInvalid: 'That code is not valid.',
    codeNetwork: 'We could not check the code. Try again.',
    codeStillOn: (code) => `${code} is still on.`,
    discountNote: (code, off) => `${code} is on: ${off}% off.`,
    otherAccount: 'You signed in with another account in the meantime. Check the email above, then continue.',
    discountGone: (code) => `${code} no longer works, so it was removed. This is the price without it.`,
    offerChanged: 'The price or the date changed. Check it below, then continue.',
    codeCoach: (name) => (name ? `Code applied. This is ${name}'s plan.` : 'Code applied. Your plan is updated.'),
    checkoutFailed: 'Could not open the payment page. Try again.',
    loadFailed: 'Could not load your plan.',
    retry: 'Try again',
    confirming: 'Confirming your payment… Do not pay again.',
    notConfirmedTitle: 'Payment not confirmed yet',
    notConfirmed: 'Do not pay again. Check again in a minute. Still waiting? Write to us:',
    checkAgain: 'Check again',
    doneTitle: 'You are all set',
    doneBody: 'Open the app and keep going.',
    memberTitle: 'You already have a plan',
    memberBody: 'You can see it or change it on your account page.',
    freeTitle: 'Your account is open',
    freeBody: 'There is nothing to pay.',
    failedTitle: 'Your payment did not go through',
    failedBody: 'Update your card to keep using the app. Do not buy a new plan.',
    updateCard: 'Update card',
    cardFailed: 'Could not open the card page. Try again.',
    setupTitle: 'Finish signing up in the app first',
    setupBody: 'Answer the questions in the app, then come back here to pick a plan.',
    openApp: 'Open the app',
    account: 'My account',
    terms: 'Terms',
    privacy: 'Privacy',
  },
  hebrew: {
    title: 'בחירת מסלול',
    payingFor: 'המסלול הוא עבור',
    yearly: 'שנתי',
    monthly: 'חודשי',
    perYear: (m) => `${m} לשנה`,
    perMonth: (m) => `${m} לחודש`,
    worksOut: (m) => `יוצא ${m} לחודש`,
    save: (m) => `חסכו ${m}`,
    pay: 'המשך לתשלום',
    opening: 'פותחים…',
    haveCode: 'יש לכם קוד?',
    codeLabel: 'קוד',
    apply: 'הפעלה',
    checking: 'בודקים…',
    codeInvalid: 'הקוד לא תקין.',
    codeNetwork: 'לא הצלחנו לבדוק את הקוד. נסו שוב.',
    codeStillOn: (code) => `הקוד ${code} עדיין פעיל.`,
    discountNote: (code, off) => `הקוד ${code} פעיל: ${off}% הנחה.`,
    otherAccount: 'בינתיים התחברתם עם חשבון אחר. בדקו את המייל למעלה והמשיכו.',
    discountGone: (code) => `הקוד ${code} כבר לא פעיל, אז הסרנו אותו. זה המחיר בלעדיו.`,
    offerChanged: 'המחיר או התאריך השתנו. בדקו אותם למטה והמשיכו.',
    codeCoach: (name) => (name ? `הקוד הופעל. זו התוכנית של ${name}.` : 'הקוד הופעל. התוכנית עודכנה.'),
    checkoutFailed: 'לא הצלחנו לפתוח את התשלום. נסו שוב.',
    loadFailed: 'לא הצלחנו לטעון את המסלול שלכם.',
    retry: 'לנסות שוב',
    confirming: 'מאשרים את התשלום… אל תשלמו שוב.',
    notConfirmedTitle: 'התשלום עדיין לא אושר',
    notConfirmed: 'אל תשלמו שוב. בדקו שוב בעוד דקה. עדיין מחכים? כתבו לנו:',
    checkAgain: 'לבדוק שוב',
    doneTitle: 'הכול מוכן',
    doneBody: 'פתחו את האפליקציה והמשיכו משם.',
    memberTitle: 'כבר יש לכם מנוי',
    memberBody: 'אפשר לראות או לשנות אותו בעמוד החשבון.',
    freeTitle: 'החשבון שלכם פתוח',
    freeBody: 'אין על מה לשלם.',
    failedTitle: 'התשלום לא עבר',
    failedBody: 'עדכנו את הכרטיס כדי להמשיך להשתמש באפליקציה. לא צריך לקנות מנוי חדש.',
    updateCard: 'עדכון כרטיס',
    cardFailed: 'לא הצלחנו לפתוח את עמוד הכרטיס. נסו שוב.',
    setupTitle: 'קודם מסיימים את ההרשמה באפליקציה',
    setupBody: 'ענו על השאלות באפליקציה, ואז חזרו לכאן לבחור מסלול.',
    openApp: 'פתיחת האפליקציה',
    account: 'החשבון שלי',
    terms: 'תנאי שימוש',
    privacy: 'פרטיות',
  },
};

function Notice({ title, body, children }) {
  return (
    <section className={`${card} p-6 sm:p-8`}>
      <h1 tabIndex={-1} className="text-[28px] leading-tight font-choice font-medium text-bc-text outline-none">{title}</h1>
      <p className="mt-2 text-[15px] font-semibold text-bc-muted">{body}</p>
      <div className="mt-6 flex flex-wrap gap-3">{children}</div>
    </section>
  );
}

function PlanOption({ id, selected, onSelect, title, price, note, badge }) {
  return (
    <label
      className={`flex cursor-pointer items-start gap-4 rounded-bc-card border-2 bg-bc-surface p-5 transition-colors focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--bc-accent)] ${
        selected ? 'border-bc-accent' : 'border-bc-border hover:border-bc-muted'
      }`}
    >
      <input type="radio" name="plan" value={id} checked={selected} onChange={() => onSelect(id)} className="sr-only" />
      <span
        aria-hidden="true"
        className={`mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 ${
          selected ? 'border-bc-accent bg-bc-accent text-bc-on-accent' : 'border-bc-border'
        }`}
      >
        {selected ? <Check size={16} strokeWidth={3} /> : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-[15px] font-bold text-bc-text">{title}</span>
          {badge ? <span className="text-[13px] font-bold text-bc-accent-text">{badge}</span> : null}
        </span>
        {/* The system font: Choice Sans leaves a gap after the digit 1, so $144 reads as "$1 44". */}
        <span className="mt-1 block text-[28px] leading-tight font-bold text-bc-text">{price}</span>
        {note ? <span className="mt-1 block text-[13px] font-semibold text-bc-muted">{note}</span> : null}
      </span>
    </label>
  );
}

/** Plans and payment on the website, for someone signed in to the account they use in the app. */
export default function PlansPage() {
  const { user } = useAuth();
  // Another account: start again with its own plan, prices and codes.
  return <Plans key={user?.id} />;
}

function Plans() {
  const { user, refreshUser } = useAuth();
  const userId = user?.id;
  const { language } = useLanguage();
  const hebrew = language === 'hebrew';
  const c = copy[language] || copy.english;
  const [params] = useSearchParams();
  const sessionId = params.get('session_id');

  const [view, setView] = useState(sessionId ? 'confirming' : 'loading');
  const [prices, setPrices] = useState(null);
  const [companyId, setCompanyId] = useState(null);
  const [plan, setPlan] = useState(() => savedChoice(userId)?.plan || 'yearly');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [codeOpen, setCodeOpen] = useState(false);
  const [code, setCode] = useState('');
  const [codeBusy, setCodeBusy] = useState(false);
  const [codeMessage, setCodeMessage] = useState(null);
  const [discount, setDiscount] = useState(() => savedChoice(userId)?.discount || null);
  const alive = useRef(true);
  const paying = useRef(false);
  const content = useRef(null);
  const settledBefore = useRef(Boolean(sessionId));

  // A new screen: keyboard and screen reader start at its title. Not on the first ordinary load.
  useEffect(() => {
    if (view === 'loading' || view === 'confirming') return;
    if (settledBefore.current) content.current?.querySelector('h1')?.focus();
    settledBefore.current = true;
  }, [view]);

  const request = useCallback(async (path, options) => {
    try {
      return await apiFetch(path, { timeoutMs: TIMEOUT_MS, ...options });
    } catch (err) {
      // The sign-in ran out: this sends them to sign in and back here.
      if (err.status === 401) refreshUser();
      throw err;
    }
  }, [refreshUser]);

  useEffect(() => {
    alive.current = true;
    rememberAfterLogin(null);
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const over = view === 'done' || view === 'member' || view === 'free';
    saveChoice(userId, over ? null : { plan, discount });
  }, [userId, view, plan, discount]);

  // Back from the payment page with the browser's Back button: the button must work again.
  useEffect(() => {
    const onShow = (event) => {
      if (!event.persisted) return;
      paying.current = false;
      setBusy(false);
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  const load = useCallback(async () => {
    setView('loading');
    setError('');
    try {
      const [status, mine] = await Promise.all([
        request('/api/onboarding/status'),
        request('/api/stripe/my-subscription'),
      ]);
      const next = planView(status, mine?.subscription);
      if (next === 'plans') {
        const offer = await request('/api/stripe/membership-prices');
        if (!offer?.monthlyDollars || !offer?.yearlyDollars) throw new Error('No prices');
        if (!alive.current) return;
        setPrices(offer);
        setCompanyId(status?.companyId || null);
      }
      if (alive.current) setView(next);
      return next;
    } catch (err) {
      console.error('Error loading plans:', err);
      if (alive.current) setView('error');
      return 'error';
    }
  }, [request]);

  // Paid only when the server knows about the subscription. Someone still in their free month
  // already has access, so access alone proves nothing.
  const confirm = useCallback(async (id) => {
    setView('confirming');
    let processed = false;
    const giveUpAt = Date.now() + CONFIRM_MAX_MS;
    for (let attempt = 0; attempt < CONFIRM_TRIES && Date.now() < giveUpAt && alive.current; attempt += 1) {
      try {
        // Stripe's own message to the server can be late, so ask the server to look now.
        if (!processed) {
          const result = await request('/api/stripe/process-checkout-session', {
            method: 'POST',
            timeoutMs: CONFIRM_MAX_MS / 2,
            body: JSON.stringify({ sessionId: id }),
          });
          processed = Boolean(result?.success);
          // Someone else's payment link, or an old one of a plan that ended: show their own page as it is now.
          if (result?.mine === false || result?.ended) {
            load();
            return;
          }
          // Stripe says this checkout was never paid: show the plans again.
          if (!processed && attempt >= 2) {
            load();
            return;
          }
        }
        const mine = await request('/api/stripe/my-subscription');
        if (mine?.subscription) {
          if (alive.current) setView(planView(null, mine.subscription) === 'failed' ? 'failed' : 'done');
          return;
        }
      } catch (err) {
        console.warn('Payment check failed, trying again', err);
      }
      await wait(CONFIRM_WAIT_MS);
    }
    if (alive.current) setView('unconfirmed');
  }, [load, request]);

  useEffect(() => {
    if (sessionId) confirm(sessionId);
    else load();
  }, [sessionId, confirm, load]);

  /** Tries the typed code and shows what it did. Returns its kind. */
  const tryCode = async () => {
    setCodeBusy(true);
    setCodeMessage(null);
    const result = await applyCode(code, companyId, request);
    if (!alive.current) return result;
    setCodeBusy(false);
    // Keep what they typed in the meantime.
    const clearTyped = () => setCode((now) => (now === code ? '' : now));
    if (result.kind === 'unlocked') {
      setView('done');
    } else if (result.kind === 'discount') {
      setDiscount({ code: result.code, percentOff: result.percentOff });
      clearTyped();
    } else if (result.kind === 'coach') {
      clearTyped();
      setCodeMessage({ ok: true, text: c.codeCoach(result.coachName) });
      load();
    } else {
      const problemText = result.kind === 'network' ? c.codeNetwork : c.codeInvalid;
      setCodeOpen(true);
      setCodeMessage({ ok: false, text: discount ? `${problemText} ${c.codeStillOn(discount.code)}` : problemText });
    }
    return result;
  };

  const submitCode = (event) => {
    event.preventDefault();
    if (!codeBusy && !busy && code.trim()) tryCode();
  };

  const openPayment = (promo) => request('/api/stripe/create-checkout-session', {
    method: 'POST',
    body: JSON.stringify({
      plan,
      returnTo: 'plans',
      promoCode: promo?.code,
      // What this page says, so the server can stop if it is no longer true.
      shown: {
        userId,
        dollars: plan === 'yearly' ? prices.yearlyDollars : prices.monthlyDollars,
        trialDays: prices.trialDays || 0,
        firstChargeAt: prices.firstChargeAt || null,
      },
    }),
  });

  const pay = async () => {
    if (paying.current || codeBusy) return;
    paying.current = true;
    setBusy(true);
    setError('');
    let leaving = false;
    try {
      let promo = discount;
      // A code typed but not applied: they expect it to count.
      if (code.trim()) {
        const result = await tryCode();
        if (result.kind !== 'discount') return;
        promo = result;
      }
      const session = await openPayment(promo);
      if (!session?.url) throw new Error('No checkout URL');
      leaving = true;
      window.location.assign(session.url);
    } catch (err) {
      const reason = err.data?.code;
      if (reason === 'already_subscribed') {
        // The server is sure, even if its own records have not caught up yet.
        if ((await load()) === 'plans') setView('member');
      } else if (reason === 'offer_changed') {
        if ((await load()) === 'plans') setError(c.offerChanged);
      } else if (reason === 'other_account') {
        setError(c.otherAccount);
        refreshUser();
      } else if (reason === 'discount_unavailable') {
        setError(c.discountGone((discount || {}).code || code.trim().toUpperCase()));
        setDiscount(null);
      } else {
        console.error('Error opening checkout:', err);
        setError(c.checkoutFailed);
      }
    } finally {
      if (!leaving) {
        paying.current = false;
        setBusy(false);
      }
    }
  };

  const updateCard = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await request('/api/stripe/create-portal-session', { method: 'POST', body: '{}' });
      if (!result?.url) throw new Error('No portal URL');
      window.location.assign(result.url);
    } catch (err) {
      console.error('Error opening billing portal:', err);
      setBusy(false);
      setError(c.cardFailed);
    }
  };

  const openApp = <Link to="/app" className={primaryButton}>{c.openApp}</Link>;
  const account = <Link to="/account" className={secondaryButton}>{c.account}</Link>;
  const problem = error ? (
    <p role="alert" className="w-full text-[15px] font-semibold text-bc-danger">{error}</p>
  ) : null;

  let body;
  if (view === 'loading' || view === 'confirming') {
    body = (
      <div role="status" className="flex flex-col items-center gap-4 py-24">
        <span className="h-8 w-8 rounded-full border-2 border-bc-border border-t-bc-accent animate-spin" aria-hidden="true" />
        <p className="text-[15px] font-semibold text-bc-muted">{view === 'confirming' ? c.confirming : <span className="sr-only">{c.title}</span>}</p>
      </div>
    );
  } else if (view === 'error') {
    body = (
      <Notice title={c.title} body={c.loadFailed}>
        <button type="button" onClick={load} className={secondaryButton}>{c.retry}</button>
      </Notice>
    );
  } else if (view === 'unconfirmed') {
    body = (
      <Notice
        title={c.notConfirmedTitle}
        body={<>{c.notConfirmed} <a href={`mailto:${HELP_EMAIL}`} dir="ltr" className={`underline underline-offset-4 rounded ${focusClass}`}>{HELP_EMAIL}</a></>}
      >
        <button type="button" onClick={() => confirm(sessionId)} className={primaryButton}>{c.checkAgain}</button>
        {account}
      </Notice>
    );
  } else if (view === 'done') {
    body = <Notice title={c.doneTitle} body={c.doneBody}>{openApp}{account}</Notice>;
  } else if (view === 'member') {
    body = <Notice title={c.memberTitle} body={c.memberBody}>{account}</Notice>;
  } else if (view === 'free') {
    body = <Notice title={c.freeTitle} body={c.freeBody}>{openApp}</Notice>;
  } else if (view === 'setup') {
    body = <Notice title={c.setupTitle} body={c.setupBody}>{openApp}</Notice>;
  } else if (view === 'failed') {
    body = (
      <Notice title={c.failedTitle} body={c.failedBody}>
        {problem}
        <button type="button" onClick={updateCard} disabled={busy} className={primaryButton}>
          {busy ? c.opening : c.updateCard}
        </button>
      </Notice>
    );
  } else {
    body = (
      <>
        <h1 tabIndex={-1} className="text-[32px] leading-tight font-choice font-medium text-bc-text outline-none">{c.title}</h1>
        {user?.email ? (
          <p className="mt-1 text-[15px] font-semibold text-bc-muted [overflow-wrap:anywhere]">
            {c.payingFor} <bdi>{user.email}</bdi>
          </p>
        ) : null}

        <fieldset className="mt-6 flex flex-col gap-3">
          <legend className="sr-only">{c.title}</legend>
          <PlanOption
            id="yearly"
            selected={plan === 'yearly'}
            onSelect={setPlan}
            title={c.yearly}
            price={c.perYear(money(prices.yearlyDollars, hebrew))}
            note={c.worksOut(money(prices.yearlyPerMonthDollars, hebrew))}
            badge={prices.savingsDollars > 0 ? c.save(money(prices.savingsDollars, hebrew)) : null}
          />
          <PlanOption
            id="monthly"
            selected={plan === 'monthly'}
            onSelect={setPlan}
            title={c.monthly}
            price={c.perMonth(money(prices.monthlyDollars, hebrew))}
          />
        </fieldset>

        <div className="mt-6">
          {problem}
          <button type="button" onClick={pay} disabled={codeBusy && !busy} aria-disabled={busy} className={`${primaryButton} mt-2 w-full aria-disabled:opacity-50 aria-disabled:cursor-not-allowed`}>
            {busy ? c.opening : c.pay}
          </button>
          {discount ? (
            <p role="status" data-testid="discount-note" className="mt-3 text-[15px] leading-snug font-bold text-bc-text">
              {c.discountNote(discount.code, discount.percentOff)}
            </p>
          ) : null}
          <p data-testid="charge-line" className="mt-3 text-[15px] leading-snug font-semibold text-bc-muted">
            {chargeLine({ prices, plan, hebrew, percentOff: discount?.percentOff })}
          </p>
        </div>

        <div className="mt-6 border-t border-bc-border pt-2">
          <button
            type="button"
            aria-expanded={codeOpen}
            aria-controls="plan-code"
            onClick={() => setCodeOpen((open) => !open)}
            className={`flex w-full min-h-[48px] items-center justify-between rounded-lg text-[15px] font-bold text-bc-text ${focusClass}`}
          >
            {c.haveCode}
            <ChevronDown size={20} aria-hidden="true" className={`transition-transform ${codeOpen ? 'rotate-180' : ''}`} />
          </button>
          {codeOpen ? (
            <form id="plan-code" onSubmit={submitCode} className="pb-2">
              <label htmlFor="code" className={fieldLabel}>{c.codeLabel}</label>
              <div className="flex gap-3">
                <input
                  id="code"
                  dir="ltr"
                  autoComplete="off"
                  autoCapitalize="characters"
                  className={`${field} min-w-0 flex-1`}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
                <button type="submit" disabled={busy || codeBusy || !code.trim()} className={secondaryButton}>
                  {codeBusy ? c.checking : c.apply}
                </button>
              </div>
            </form>
          ) : null}
          {codeMessage ? (
            <p role="status" className={`pb-2 text-[15px] font-semibold ${codeMessage.ok ? 'text-bc-text' : 'text-bc-danger'}`}>
              {codeMessage.text}
            </p>
          ) : null}
        </div>

        <p className="mt-4 flex gap-5 text-[13px] font-semibold text-bc-muted">
          <Link to="/terms" className={`inline-flex min-h-[44px] items-center underline underline-offset-4 rounded ${focusClass}`}>{c.terms}</Link>
          <Link to="/privacy-policy" className={`inline-flex min-h-[44px] items-center underline underline-offset-4 rounded ${focusClass}`}>{c.privacy}</Link>
        </p>
      </>
    );
  }

  return (
    <AccountShell>
      <div ref={content} className="mx-auto max-w-xl px-4 sm:px-6 py-10 lg:py-14">{body}</div>
    </AccountShell>
  );
}
