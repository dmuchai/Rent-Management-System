import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { User } from "@shared/schema";
import { API_BASE_URL } from "@/lib/config";
import { apiRequest } from "@/lib/queryClient";
import { AUTH_QUERY_KEYS } from "@/lib/auth-keys";
import { supabase } from "@/lib/supabase";

// Import auth utility to access the same clearing functions
import "../lib/auth";

// Re-declare the functions locally to avoid circular imports
function clearAuthStorageLocal() {
  const authKeys = [
    'supabase-auth-token', 'supabase-refresh-token', 'supabase.auth.token', 'sb-auth-token',
    'auth-token', 'access-token', 'refresh-token', 'auth-user', 'user-session', 'auth-session', 'jwt-token', 'bearer-token',
  ];

  authKeys.forEach(key => {
    localStorage.removeItem(key);
    sessionStorage.removeItem(key);
  });

  const authPatterns = /^sb-.*-auth|auth|token|supabase|session/i;

  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (key && authPatterns.test(key)) localStorage.removeItem(key);
  }

  for (let i = sessionStorage.length - 1; i >= 0; i--) {
    const key = sessionStorage.key(i);
    if (key && authPatterns.test(key)) sessionStorage.removeItem(key);
  }
}

export function useAuth() {
  const queryClient = useQueryClient();
  const [sessionUser, setSessionUser] = useState<{ id: string } | null>(null);
  const [sessionChecked, setSessionChecked] = useState(false);

  useEffect(() => {
    let isMounted = true;

    const loadSession = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (isMounted) {
          setSessionUser(session?.user ? { id: session.user.id } : null);
        }
      } finally {
        if (isMounted) setSessionChecked(true);
      }
    };

    loadSession();

    const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!isMounted) return;
      setSessionUser(session?.user ? { id: session.user.id } : null);
    });

    return () => {
      isMounted = false;
      authListener?.subscription?.unsubscribe();
    };
  }, []);

  // Handle logout parameter from server redirect
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('logout') === 'true') {
      console.log('Logout detected, clearing all cache and forcing fresh auth check');

      // Clear all React Query cache
      queryClient.clear();

      // Clear only authentication-related browser storage
      clearAuthStorageLocal();

      // Remove logout parameter from URL
      const url = new URL(window.location.href);
      url.searchParams.delete('logout');
      url.searchParams.delete('t');
      window.history.replaceState({}, '', url.toString());

      // Force refetch of auth status
      queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEYS.user });
    }
  }, [queryClient]);

  const { data: user, isLoading, error } = useQuery<User>({
    queryKey: AUTH_QUERY_KEYS.user,
    queryFn: async (): Promise<User> => {
      console.log('[useAuth] Fetching user from API...');

      // CRITICAL FIX FOR MOBILE: Check Supabase session first
      // This prevents redirect loops by ensuring we have auth state immediately
      const { data: { session } } = await supabase.auth.getSession();

      if (!session) {
        console.log('[useAuth] No Supabase session found');
        throw new Error('No session');
      }

      console.log('[useAuth] Supabase session found, user ID:', session.user.id);

      // Use apiRequest so the Supabase access token (if present) is attached
      // via Authorization header. This keeps server-side and client-side
      // auth validation consistent.
      const response = await apiRequest("GET", "/api/auth?action=user");

      if (!response.ok) {
        console.error('[useAuth] API returned error:', response.status, response.statusText);
        throw new Error(`Authentication failed: ${response.status} ${response.statusText}`);
      }

      const userData = await response.json();
      console.log('[useAuth] User data received:', JSON.stringify({ id: userData.id, role: userData.role }));
      return userData;
    },
    // A trusted-context denial is an authorization decision, not a transient
    // network failure. Keep one retry for other temporary failures.
    retry: (failureCount, queryError) => failureCount < 1
      && !(queryError instanceof Error && queryError.message === 'No trusted account context is available'),
    retryDelay: 500, // Wait 500ms before retry
  });

  return {
    user,
    isLoading: isLoading || !sessionChecked,
    error,
    isAuthenticated: !!user || !!sessionUser,
  };
}
