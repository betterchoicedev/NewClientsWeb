import React, { useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { secondaryButton, textButton } from './ui';

const copy = {
  english: { title: 'No connection', body: 'We could not reach the server.', retry: 'Try again', signOut: 'Sign out' },
  hebrew: { title: 'אין חיבור', body: 'לא הצלחנו להגיע לשרת.', retry: 'לנסות שוב', signOut: 'התנתקות' },
};

function Unreachable() {
  const { refreshUser, signOut } = useAuth();
  const { language, direction } = useLanguage();
  const c = copy[language] || copy.english;
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    await refreshUser();
    setBusy(false);
  };
  return (
    <main dir={direction} className="min-h-screen flex flex-col items-center justify-center gap-2 bg-bc-canvas px-4 text-center font-system">
      <h1 className="text-[28px] leading-tight font-choice font-medium text-bc-text">{c.title}</h1>
      <p role="alert" className="text-[15px] font-semibold text-bc-muted">{c.body}</p>
      <div className="mt-4 flex flex-wrap justify-center gap-3">
        <button type="button" onClick={retry} disabled={busy} className={secondaryButton}>{c.retry}</button>
        <button type="button" onClick={signOut} className={textButton}>{c.signOut}</button>
      </div>
    </main>
  );
}

/** Protected route: waits for the session, then sends signed-out visitors to /login. */
export default function RequireAuth({ children }) {
  const { isAuthenticated, loading, unreachable } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-bc-canvas" role="status" aria-live="polite">
        <span className="h-8 w-8 rounded-full border-2 border-bc-border border-t-bc-accent animate-spin" />
        <span className="sr-only">Loading</span>
      </div>
    );
  }

  if (unreachable) return <Unreachable />;

  if (!isAuthenticated) {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }

  return children;
}
