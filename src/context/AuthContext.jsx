import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { getCurrentUser, signOut as authSignOut } from '../supabase/auth';
import { getStoredSession, SESSION_KEY } from '../lib/apiClient';

const AuthContext = createContext({});

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  // Signed in here, but the server could not be asked who this is.
  const [unreachable, setUnreachable] = useState(false);

  const refreshUser = useCallback(async () => {
    const session = getStoredSession();
    if (!session?.access_token) {
      setUser(null);
      setUnreachable(false);
      return;
    }
    const { user: currentUser, error } = await getCurrentUser();
    const noAnswer = Boolean(error) && Boolean(getStoredSession()?.access_token);
    setUnreachable(noAnswer);
    // No answer is not "signed out": keep whoever was here.
    if (!noAnswer) setUser(currentUser ?? null);
  }, []);

  useEffect(() => {
    const init = async () => {
      try {
        await refreshUser();
      } catch (error) {
        console.error('Error loading auth session:', error);
        setUser(null);
      } finally {
        setLoading(false);
      }
    };

    init();

    const onAuthChanged = () => {
      refreshUser();
    };
    // Signed out, or in as someone else, in another tab.
    const onOtherTab = (event) => {
      if (event.key === SESSION_KEY || event.key === null) refreshUser();
    };
    window.addEventListener('bc-auth-changed', onAuthChanged);
    window.addEventListener('storage', onOtherTab);
    return () => {
      window.removeEventListener('bc-auth-changed', onAuthChanged);
      window.removeEventListener('storage', onOtherTab);
    };
  }, [refreshUser]);

  const signOut = async () => {
    await authSignOut();
    setUser(null);
  };

  const value = {
    user,
    loading,
    isAuthenticated: !!user,
    unreachable: unreachable && !user,
    signOut,
    refreshUser,
    userDisplayName: user?.user_metadata?.first_name
      ? `${user.user_metadata.first_name} ${user.user_metadata.last_name || ''}`.trim()
      : user?.email?.split('@')[0] || 'User',
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
