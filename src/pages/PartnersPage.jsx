import React, { useId, useState } from 'react';
import { BarChart3, QrCode, Smartphone } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import MarketingShell from '../components/brand/MarketingShell';
import { card, field, fieldLabel, primaryButton, titleFont } from '../components/brand/ui';

const API_URL = process.env.REACT_APP_API_URL || 'https://newclientsweb-615263253386.me-west1.run.app';

// The partner programme, for gyms, trainers, clinics and workplaces: their own code and QR,
// their logo in the app for the people who join through it, and a live sign-up report.
const copy = {
  english: {
    eyebrow: 'For gyms, trainers, clinics and teams',
    title: 'Bring BetterChoice to your members',
    lead: 'Your own code and QR code, your logo inside the app, and a live report of who joined. Your members get a nutrition and training coach in their pocket.',
    cta: 'Become a partner',
    howTitle: 'How it works',
    steps: [
      { icon: 'qr', title: 'You get a code and a QR code', body: 'A short code like HOME4SPORT, a link, and a print-ready QR code. Put it on the wall, a flyer or your Instagram.' },
      { icon: 'phone', title: 'Members scan and join', body: 'Scanning opens the BetterChoice app with your code already in. No typing. Your logo appears on their home screen.' },
      { icon: 'chart', title: 'You see the results', body: 'A live report shows how many signed up, finished setup and are on a plan, for each code and each place you put it.' },
    ],
    membersTitle: 'What your members get',
    members: [
      'Log a meal by photo, voice or text in seconds',
      'A daily plan for food and training that fits their goal',
      'Beti, an AI coach that answers and keeps them on track',
      'Your name and logo in the app, so it feels like yours',
    ],
    youTitle: 'What you get',
    you: [
      'Your own codes: one for the business, one per trainer if you like',
      'A QR code for every place you hang it, counted separately',
      'Sign-ups, setup and plans in one report, as numbers only',
      'Your own offer or trial for the people you bring',
    ],
    reportTitle: 'The report, at a glance',
    reportNote: 'Example numbers',
    tiles: [['Signed up', '48'], ['Finished setup', '39'], ['On a plan now', '27']],
    sources: [['QR code · front desk', '21'], ['QR code · flyer', '9'], ['Link · Instagram', '14'], ['Typed the code', '4']],
    privacyTitle: 'Private by design',
    privacy: 'You see counts, never names from the report. A member who joins through you is listed as your client, as described in our Privacy Policy.',
    formTitle: 'Tell us about your business',
    name: 'Your name',
    business: 'Business name',
    email: 'Email',
    phone: 'Phone (optional)',
    message: 'Anything we should know? (optional)',
    send: 'Send',
    sending: 'Sending…',
    sent: 'Thanks. We will get back to you within two working days.',
    failed: 'That did not go through. Please try again.',
    required: 'Please fill in your name, business name and a valid email.',
  },
  hebrew: {
    eyebrow: 'לחדרי כושר, מאמנים, קליניקות וצוותים',
    title: 'הביאו את BetterChoice למתאמנים שלכם',
    lead: 'קוד וקוד QR משלכם, הלוגו שלכם בתוך האפליקציה, ודוח חי של מי שהצטרף. המתאמנים מקבלים מאמן תזונה ואימונים בכיס.',
    cta: 'להצטרף כשותפים',
    howTitle: 'איך זה עובד',
    steps: [
      { icon: 'qr', title: 'מקבלים קוד וקוד QR', body: 'קוד קצר כמו HOME4SPORT, קישור וקוד QR מוכן להדפסה. תולים על הקיר, על פלאייר או באינסטגרם.' },
      { icon: 'phone', title: 'המתאמנים סורקים ומצטרפים', body: 'הסריקה פותחת את אפליקציית BetterChoice כשהקוד כבר בפנים. בלי להקליד. הלוגו שלכם מופיע במסך הבית שלהם.' },
      { icon: 'chart', title: 'רואים את התוצאות', body: 'דוח חי מראה כמה נרשמו, סיימו הגדרה ונמצאים במסלול, לכל קוד ולכל מקום שבו תליתם אותו.' },
    ],
    membersTitle: 'מה המתאמנים מקבלים',
    members: [
      'תיעוד ארוחה בצילום, בקול או בטקסט, בשניות',
      'תוכנית יומית לאוכל ולאימונים שמתאימה למטרה',
      'בתי, מאמנת AI שעונה ושומרת על המסלול',
      'השם והלוגו שלכם באפליקציה, כדי שזה ירגיש שלכם',
    ],
    youTitle: 'מה אתם מקבלים',
    you: [
      'קודים משלכם: אחד לעסק, ואחד לכל מאמן אם רוצים',
      'קוד QR לכל מקום שבו תולים אותו, עם ספירה נפרדת',
      'הרשמות, הגדרה ומסלולים בדוח אחד, במספרים בלבד',
      'הצעה או תקופת ניסיון משלכם למי שאתם מביאים',
    ],
    reportTitle: 'הדוח, במבט אחד',
    reportNote: 'מספרים לדוגמה',
    tiles: [['נרשמו', '48'], ['סיימו הגדרה', '39'], ['במסלול כרגע', '27']],
    sources: [['קוד QR · דלפק קבלה', '21'], ['קוד QR · פלאייר', '9'], ['קישור · אינסטגרם', '14'], ['הקלידו את הקוד', '4']],
    privacyTitle: 'פרטיות מובנית',
    privacy: 'בדוח רואים מספרים, אף פעם לא שמות. מתאמן שמצטרף דרככם רשום כלקוח שלכם, כמתואר במדיניות הפרטיות שלנו.',
    formTitle: 'ספרו לנו על העסק',
    name: 'השם שלך',
    business: 'שם העסק',
    email: 'אימייל',
    phone: 'טלפון (לא חובה)',
    message: 'משהו שכדאי שנדע? (לא חובה)',
    send: 'שליחה',
    sending: 'שולחים…',
    sent: 'תודה. נחזור אליכם בתוך שני ימי עבודה.',
    failed: 'השליחה לא הצליחה. נסו שוב.',
    required: 'נא למלא שם, שם עסק ואימייל תקין.',
  },
};

const ICONS = { qr: QrCode, phone: Smartphone, chart: BarChart3 };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function PartnerForm({ c }) {
  const id = useId();
  const [form, setForm] = useState({ name: '', business: '', email: '', phone: '', message: '' });
  const [status, setStatus] = useState('idle'); // idle | invalid | sending | sent | failed
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    if (!form.name.trim() || !form.business.trim() || !EMAIL.test(form.email.trim())) {
      setStatus('invalid');
      return;
    }
    setStatus('sending');
    try {
      const res = await fetch(`${API_URL}/api/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: form.name.trim(),
          email: form.email.trim(),
          phone: form.phone.trim() || null,
          message: `[Partner programme] Business: ${form.business.trim()}\n${form.message.trim()}`.trim(),
        }),
      });
      setStatus(res.ok ? 'sent' : 'failed');
    } catch (_) {
      setStatus('failed');
    }
  };

  if (status === 'sent') {
    return <p role="status" className="text-[17px] font-semibold text-bc-text">{c.sent}</p>;
  }

  const input = (key, label, props = {}) => (
    <div>
      <label htmlFor={`${id}-${key}`} className={fieldLabel}>{label}</label>
      <input id={`${id}-${key}`} className={field} value={form[key]} onChange={set(key)} {...props} />
    </div>
  );

  return (
    <form onSubmit={submit} noValidate className="grid gap-4 sm:grid-cols-2">
      {input('name', c.name, { autoComplete: 'name', required: true })}
      {input('business', c.business, { autoComplete: 'organization', required: true })}
      {input('email', c.email, { type: 'email', autoComplete: 'email', inputMode: 'email', dir: 'ltr', required: true })}
      {input('phone', c.phone, { type: 'tel', autoComplete: 'tel', inputMode: 'tel', dir: 'ltr' })}
      <div className="sm:col-span-2">
        <label htmlFor={`${id}-message`} className={fieldLabel}>{c.message}</label>
        <textarea id={`${id}-message`} className={`${field} min-h-[112px] py-3`} value={form.message} onChange={set('message')} maxLength={1000} />
      </div>
      <div className="sm:col-span-2 flex flex-wrap items-center gap-4">
        <button type="submit" className={primaryButton} disabled={status === 'sending'}>
          {status === 'sending' ? c.sending : c.send}
        </button>
        {status === 'invalid' ? <p role="alert" className="text-[13px] font-semibold text-bc-text">{c.required}</p> : null}
        {status === 'failed' ? <p role="alert" className="text-[13px] font-semibold text-bc-text">{c.failed}</p> : null}
      </div>
    </form>
  );
}

export default function PartnersPage() {
  const { language } = useLanguage();
  const c = copy[language] || copy.english;
  const formId = 'partner-form';
  const h2 = `text-[24px] sm:text-[28px] leading-tight text-bc-text ${titleFont()}`;
  const list = 'space-y-3 text-[15px] leading-relaxed text-bc-text list-disc ps-5 marker:text-bc-accent';

  return (
    <MarketingShell>
      <section className="mx-auto max-w-6xl px-4 sm:px-6 pt-12 pb-10 sm:pt-20 sm:pb-16">
        <p className="text-[13px] font-semibold text-bc-muted">{c.eyebrow}</p>
        <h1 className={`mt-3 max-w-3xl text-[36px] sm:text-[52px] leading-[1.05] text-bc-text ${titleFont()}`}>{c.title}</h1>
        <p className="mt-5 max-w-2xl text-[17px] leading-relaxed text-bc-muted">{c.lead}</p>
        <a href={`#${formId}`} className={`${primaryButton} mt-8`}>{c.cta}</a>
      </section>

      <section className="mx-auto max-w-6xl px-4 sm:px-6 py-10" aria-labelledby="partners-how">
        <h2 id="partners-how" className={h2}>{c.howTitle}</h2>
        <ol className="mt-6 grid gap-4 md:grid-cols-3">
          {c.steps.map((step, index) => {
            const Icon = ICONS[step.icon];
            return (
              <li key={step.title} className={`${card} p-6`}>
                <div className="flex items-center gap-3">
                  <span className="inline-flex h-11 w-11 items-center justify-center rounded-full bg-bc-surface2 text-bc-text">
                    <Icon size={22} aria-hidden />
                  </span>
                  <span className="text-[13px] font-semibold tabular-nums text-bc-muted">{index + 1}</span>
                </div>
                <h3 className="mt-4 text-[19px] font-bold text-bc-text">{step.title}</h3>
                <p className="mt-2 text-[15px] leading-relaxed text-bc-muted">{step.body}</p>
              </li>
            );
          })}
        </ol>
      </section>

      <section className="mx-auto max-w-6xl px-4 sm:px-6 py-10 grid gap-10 md:grid-cols-2">
        <div>
          <h2 className={h2}>{c.membersTitle}</h2>
          <ul className={`${list} mt-5`}>{c.members.map((line) => <li key={line}>{line}</li>)}</ul>
        </div>
        <div>
          <h2 className={h2}>{c.youTitle}</h2>
          <ul className={`${list} mt-5`}>{c.you.map((line) => <li key={line}>{line}</li>)}</ul>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-4 sm:px-6 py-10" aria-labelledby="partners-report">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="partners-report" className={h2}>{c.reportTitle}</h2>
          <p className="text-[13px] font-semibold text-bc-muted">{c.reportNote}</p>
        </div>
        <div className={`${card} mt-6 p-5 sm:p-8`}>
          <dl className="grid gap-3 sm:grid-cols-3">
            {c.tiles.map(([label, value]) => (
              <div key={label} className="rounded-bc-field border border-bc-border p-4">
                <dt className="text-[13px] font-semibold text-bc-muted">{label}</dt>
                <dd className="mt-1 text-[32px] font-bold leading-none tabular-nums text-bc-text">{value}</dd>
              </div>
            ))}
          </dl>
          <ul className="mt-5 divide-y divide-bc-border">
            {c.sources.map(([label, value]) => (
              <li key={label} className="flex items-center justify-between gap-4 py-3 text-[15px]">
                <span className="min-w-0 text-bc-text">{label}</span>
                <span className="font-bold tabular-nums text-bc-text">{value}</span>
              </li>
            ))}
          </ul>
        </div>
        <h3 className="mt-8 text-[17px] font-bold text-bc-text">{c.privacyTitle}</h3>
        <p className="mt-2 max-w-2xl text-[15px] leading-relaxed text-bc-muted">{c.privacy}</p>
      </section>

      <section id={formId} className="mx-auto max-w-6xl px-4 sm:px-6 py-10 pb-20 scroll-mt-20" aria-labelledby="partners-form-title">
        <div className={`${card} p-5 sm:p-8`}>
          <h2 id="partners-form-title" className={h2}>{c.formTitle}</h2>
          <div className="mt-6">
            <PartnerForm c={c} />
          </div>
        </div>
      </section>
    </MarketingShell>
  );
}
