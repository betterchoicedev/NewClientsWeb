import React, { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AuthShell } from '../components/brand/AuthShell';
import { primaryButton } from '../components/brand/ui';
import { useLanguage } from '../context/LanguageContext';
import { apiFetch } from '../lib/apiClient';

const copy = {
  english: {
    working: ['One moment', ''],
    done: ['You will not get these emails anymore', 'You can turn them on again in the app: Settings, Reminders.'],
    failed: ['That did not work', 'Check your connection and try again.'],
    badLink: ['This link is not complete', 'Open the link in the email again, or turn the emails off in the app: Settings, Reminders.'],
    retry: 'Try again',
  },
  hebrew: {
    working: ['רגע אחד', ''],
    done: ['לא נשלח לכם יותר את המיילים האלה', 'אפשר להפעיל אותם שוב באפליקציה: הגדרות, תזכורות.'],
    failed: ['זה לא עבד', 'בדקו את החיבור ונסו שוב.'],
    badLink: ['הקישור לא שלם', 'פתחו שוב את הקישור מהמייל, או כבו את המיילים באפליקציה: הגדרות, תזכורות.'],
    retry: 'לנסות שוב',
  },
};

/** /unsubscribe?t=…: the link in every email. Opening it is the only step. */
export default function UnsubscribePage() {
  const { language } = useLanguage();
  const [params] = useSearchParams();
  const token = params.get('t') || '';
  const [state, setState] = useState('working');

  const run = useCallback(async () => {
    setState('working');
    try {
      await apiFetch(`/api/email/unsubscribe?t=${encodeURIComponent(token)}`, { method: 'POST', skipAuth: true });
      setState('done');
    } catch (error) {
      setState(error.status === 400 ? 'badLink' : 'failed');
    }
  }, [token]);

  useEffect(() => {
    run();
  }, [run]);

  const c = copy[language] || copy.english;
  const [title, body] = c[state];
  return (
    <AuthShell title={title} subtitle={body}>
      <div role="status" className="sr-only">{title}</div>
      {state === 'failed' ? (
        <button type="button" onClick={run} className={`${primaryButton} w-full`}>{c.retry}</button>
      ) : null}
    </AuthShell>
  );
}
