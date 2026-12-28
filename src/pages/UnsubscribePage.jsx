import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AuthShell } from '../components/brand/AuthShell';
import { primaryButton } from '../components/brand/ui';
import { useLanguage } from '../context/LanguageContext';
import { apiFetch } from '../lib/apiClient';

const copy = {
  english: {
    ask: ['Stop our emails?', 'You will not get tips and offers from us anymore.'],
    done: ['You will not get these emails anymore', 'You can turn them on again in the app: Settings, Reminders.'],
    failed: ['That did not work', 'Try again in a minute.'],
    badLink: ['This link is not complete', 'Open the link in the email again, or turn the emails off in the app: Settings, Reminders.'],
    stop: 'Stop the emails',
    working: 'One moment…',
    retry: 'Try again',
  },
  hebrew: {
    ask: ['להפסיק לקבל מיילים?', 'לא נשלח לכם יותר טיפים ומבצעים.'],
    done: ['לא נשלח לכם יותר את המיילים האלה', 'אפשר להפעיל אותם שוב באפליקציה: הגדרות, תזכורות.'],
    failed: ['זה לא עבד', 'נסו שוב בעוד דקה.'],
    badLink: ['הקישור לא שלם', 'פתחו שוב את הקישור מהמייל, או כבו את המיילים באפליקציה: הגדרות, תזכורות.'],
    stop: 'להפסיק את המיילים',
    working: 'רגע אחד…',
    retry: 'לנסות שוב',
  },
};

/**
 * /unsubscribe?t=…&lang=he|en: the link in every email. One tap, not zero: mail scanners open links
 * by themselves and would take people off the list.
 */
export default function UnsubscribePage() {
  const { language, setLanguage, setDirection } = useLanguage();
  const [params] = useSearchParams();
  const token = params.get('t') || '';
  // Open in the email's own language. The language button still works after that.
  const emailLanguage = { he: 'hebrew', en: 'english' }[params.get('lang')];
  useEffect(() => {
    if (!emailLanguage) return;
    setLanguage(emailLanguage);
    setDirection(emailLanguage === 'hebrew' ? 'rtl' : 'ltr');
  }, [emailLanguage, setLanguage, setDirection]);
  const [state, setState] = useState(token ? 'ask' : 'badLink');
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      await apiFetch(`/api/email/unsubscribe?t=${encodeURIComponent(token)}`, {
        method: 'POST',
        skipAuth: true,
        signal: AbortSignal.timeout?.(20000),
      });
      setState('done');
    } catch (error) {
      setState(error.status === 400 ? 'badLink' : 'failed');
    }
    setBusy(false);
  };

  const c = copy[language] || copy.english;
  const [title, body] = c[state];
  return (
    <AuthShell title={title} subtitle={body}>
      <div role="status" className="sr-only">{title}</div>
      {state === 'ask' || state === 'failed' ? (
        <button type="button" onClick={run} disabled={busy} className={`${primaryButton} w-full`}>
          {busy ? c.working : state === 'ask' ? c.stop : c.retry}
        </button>
      ) : null}
    </AuthShell>
  );
}
