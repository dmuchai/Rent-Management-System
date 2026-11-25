/**
 * Cache refresh for server-owned data. Production business tables are read
 * through scoped API routes; the browser does not subscribe to row payloads.
 * A visible tab refreshes affected queries at most 30 seconds after an
 * external change, and immediately when it regains focus.
 */
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

interface UseRealtimeSubscriptionOptions {
  tableName: string;
  queryKey: string[];
  enabled?: boolean;
}

const REFRESH_INTERVAL_MS = 30_000;

export function useRealtimeSubscription(
  _tableName: string,
  queryKey: string[],
  options?: { enabled?: boolean }
) {
  const queryClient = useQueryClient();
  const enabled = options?.enabled !== false;
  const keyString = Array.isArray(queryKey) ? queryKey.join('|') : '';

  useEffect(() => {
    if (!enabled || !keyString) return;
    const keys = Array.from(new Set(keyString.split('|').filter(Boolean)));
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      for (const key of keys) {
        queryClient.invalidateQueries({ queryKey: [key], refetchType: 'active' });
      }
    };
    const timer = window.setInterval(refresh, REFRESH_INTERVAL_MS);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled, keyString, queryClient]);
}

export function useRealtimeSubscriptionAdvanced({
  tableName,
  queryKey,
  enabled = true,
}: UseRealtimeSubscriptionOptions) {
  return useRealtimeSubscription(tableName, queryKey, { enabled });
}
