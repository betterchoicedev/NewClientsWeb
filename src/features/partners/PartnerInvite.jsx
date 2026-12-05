import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLanguage } from '../../context/LanguageContext';
import { AuthShell } from '../../components/brand/AuthShell';
import StoreBadges from '../../components/brand/StoreBadges';
import { detectMobilePlatform } from '../../components/brand/storeLinks';
import { useTheme } from '../../context/ThemeContext';
import { primaryButton, secondaryButton } from '../../components/brand/ui';
import { coachThemeVars } from './coachThemes';

const API_URL = process.env.REACT_APP_API_URL || 'https://newclientsweb-615263253386.me-west1.run.app';
const CODE_RE = /^[A-Z0-9-]{3,20}$/;

/** "DANA" from "#c=dana&s=qr-wall" (or "?c=dana"); null when there is no usable code. */
export function inviteCodeFrom(hash, search = '') {
  for (const part of [String(hash || '').replace(/^#/, ''), String(search || '').replace(/^\?/, '')]) {
    const code = (new URLSearchParams(part).get('c') || '').trim().toUpperCase();
    if (CODE_RE.test(code)) return code;
  }
  return null;
}

/** The link that opens the app's signup with the same code and label. */
export function appInviteUrl(hash, search = '') {
  const code = inviteCodeFrom(hash, search);
  if (!code) return null;
  const params = new URLSearchParams(String(hash || '').replace(/^#/, '') || String(search || '').replace(/^\?/, ''));
  const label = (params.get('s') || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
  return `betterchoicemobile://signup#c=${code}${label ? `&s=${label}` : ''}`;
}

const copy = {
  english: {
    loading: 'One moment…',
    title: (who) => `${who} invited you`,
    plainTitle: "You're invited",
    with: (company) => `with ${company}`,
    phone: 'Signup happens in the BetterChoice app. Get the app, then open this link again or type the code at signup.',
    desktop: 'Signup happens in the BetterChoice app. Open this link on your phone, or get the app and type the code at signup.',
    codeLabel: 'Your code',
    open: 'I have the app: open it',
    get: 'Get the app',
    unknownTitle: 'This code was not found',
    unknown: 'Check the code with whoever sent it. You can still get the app and sign up without one.',
    home: 'Back to BetterChoice',
  },
  hebrew: {
    loading: 'רגע אחד…',
    title: (who) => `הזמנה מ-${who}`,
    plainTitle: 'הוזמנתם להצטרף',
    with: (company) => `עם ${company}`,
    phone: 'ההרשמה מתבצעת באפליקציית BetterChoice. הורידו את האפליקציה, ואז פתחו שוב את הקישור הזה או הקלידו את הקוד בהרשמה.',
    desktop: 'ההרשמה מתבצעת באפליקציית BetterChoice. פתחו את הקישור בטלפון, או הורידו את האפליקציה והקלידו את הקוד בהרשמה.',
    codeLabel: 'הקוד שלכם',
    open: 'יש לי את האפליקציה: לפתוח',
    get: 'להורדת האפליקציה',
    unknownTitle: 'הקוד הזה לא נמצא',
    unknown: 'בדקו את הקוד עם מי ששלח אותו. אפשר עדיין להוריד את האפליקציה ולהירשם בלי קוד.',
    home: 'חזרה ל-BetterChoice',
  },
};

/**
 * `/signup#c=CODE` opened in a browser: on a computer, or on a phone where the link did not
 * open the app. Shows who invited the visitor (photo, name, title and logo, in the coach's accent
 * colour when they chose one), the code to type after
 * installing, and the way into the app. No signup form: accounts are created in the app.
 */
export default function PartnerInvite({ hash, search }) {
  const { language } = useLanguage();
  const c = copy[language] || copy.english;
  const code = inviteCodeFrom(hash, search);
  const [state, setState] = useState({ status: 'loading', invite: null });
  const [logoFailed, setLogoFailed] = useState(false);
  const [photoFailed, setPhotoFailed] = useState(false);
  const { isDarkMode } = useTheme();
  const isPhone = Boolean(detectMobilePlatform());

  useEffect(() => {
    let alive = true;
    setState({ status: 'loading', invite: null });
    setLogoFailed(false);
    setPhotoFailed(false);
    fetch(`${API_URL}/api/invite-codes/${encodeURIComponent(code)}`, { headers: { Accept: 'application/json' } })
      .then(async (res) => {
        if (!alive) return;
        if (res.status === 404) return setState({ status: 'unknown', invite: null });
        const body = res.ok ? await res.json().catch(() => null) : null;
        // A lookup problem must not block the visitor: fall back to the plain invitation.
        setState({ status: 'ready', invite: body?.invite || null });
      })
      .catch(() => { if (alive) setState({ status: 'ready', invite: null }); });
    return () => { alive = false; };
  }, [code]);

  if (state.status === 'loading') {
    return <AuthShell key="invite-loading" title={c.loading} subtitle="" />;
  }

  if (state.status === 'unknown') {
    return (
      <AuthShell key="invite-unknown" title={c.unknownTitle} subtitle={c.unknown}>
        <div className="flex flex-col gap-3">
          <a href="/get" className={`${primaryButton} w-full`}>{c.get}</a>
          <Link to="/" className={`${secondaryButton} w-full`}>{c.home}</Link>
        </div>
      </AuthShell>
    );
  }

  const invite = state.invite;
  const who = invite?.dietitian?.name || invite?.company?.name || '';
  const company = invite?.company?.name && invite.company.name !== who ? invite.company.name : '';
  // The coach's own logo when they set one, otherwise their company's.
  const logoSource = invite?.experience?.logoUrl || invite?.company?.logoUrl;
  const logoUrl = !logoFailed && logoSource ? logoSource : null;
  const photoUrl = !photoFailed && invite?.dietitian?.photoUrl ? invite.dietitian.photoUrl : null;
  const jobTitle = invite?.dietitian?.title || '';

  return (
    <AuthShell key="invite" title={who ? c.title(who) : c.plainTitle} subtitle={isPhone ? c.phone : c.desktop}>
      {/* The coach's accent applies inside this block only; the page frame keeps the site's colours. */}
      <div className="flex flex-col gap-5" style={coachThemeVars(invite?.experience?.theme, isDarkMode)}>
        {photoUrl || jobTitle ? (
          <div className="flex items-center gap-3">
            {photoUrl ? (
              <img
                src={photoUrl}
                alt=""
                className="h-16 w-16 shrink-0 rounded-full border-2 border-bc-accent object-cover"
                onError={() => setPhotoFailed(true)}
              />
            ) : null}
            <div className="min-w-0">
              {invite?.dietitian?.name ? <p className="break-words text-[17px] font-bold text-bc-text">{invite.dietitian.name}</p> : null}
              {jobTitle ? <p className="break-words text-[15px] font-semibold text-bc-muted">{jobTitle}</p> : null}
            </div>
          </div>
        ) : null}

        {company || logoUrl ? (
          <div className="flex items-center gap-3">
            {logoUrl ? (
              <span className="inline-flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-bc-field border border-bc-border bg-bc-surface">
                <img src={logoUrl} alt="" className="max-h-9 max-w-9 object-contain" onError={() => setLogoFailed(true)} />
              </span>
            ) : null}
            {company ? <p className="min-w-0 text-[15px] font-semibold text-bc-text">{c.with(company)}</p> : null}
          </div>
        ) : null}

        <div className="rounded-bc-field border border-bc-border p-4">
          <p className="text-[13px] font-semibold text-bc-muted">{c.codeLabel}</p>
          <p className="mt-1 break-all font-mono text-[32px] font-bold leading-none tracking-wider text-bc-text" dir="ltr">{code}</p>
        </div>

        {isPhone ? (
          <div className="flex flex-col gap-3">
            <a href="/get" className={`${primaryButton} w-full`}>{c.get}</a>
            <a href={appInviteUrl(hash, search)} className={`${secondaryButton} w-full`}>{c.open}</a>
          </div>
        ) : (
          <StoreBadges />
        )}
      </div>
    </AuthShell>
  );
}
