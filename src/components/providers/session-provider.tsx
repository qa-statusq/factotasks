"use client";

import { createContext, useContext, useEffect, useMemo } from "react";
import { useCachedFetch, clearAllCache, onAuthFailure } from "@/lib/client-cache";
import { endDeadSession } from "@/lib/signout";
import type { Me } from "@/lib/types";

/**
 * The one way a dead session leaves the tab: every cache cleared, then a HARD
 * replace to /login?expired=1 (not router.replace: the SPA that just 401'd
 * still holds the dead session's screens in Next's client router cache — Back
 * must not be able to repaint them).
 *
 * A REVOKED token (ended from Signed-in devices, password/role changed,
 * deactivated) still decodes fine in the proxy, which bounces signed-in users
 * off a plain /login. The ?expired flag makes the proxy render the login screen
 * and expire the cookie on that same response, so there is no /login → / → 401
 * ping-pong and no stranded "error on the dashboard" — whatever the browser did
 * with earlier Set-Cookie headers.
 */
function sessionDied() {
  clearAllCache();
  void endDeadSession();
}

interface SessionValue {
  me: Me | null;
  loading: boolean;
  isAdmin: boolean;
  /** /api/auth/me failed (network, 5xx): who we are is unknown, not "a member". */
  error: boolean;
  refresh: () => void;
}

const SessionCtx = createContext<SessionValue>({ me: null, loading: true, isAdmin: false, error: false, refresh: () => {} });

/** Current signed-in user — fetched ONCE and shared, instead of every page
 * calling `/api/auth/me` on its own (and on every navigation). */
export function useSession() {
  return useContext(SessionCtx);
}

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const { data, loading, error, refresh } = useCachedFetch<{ user?: Me }>("/api/auth/me", {
    onError: (e) => {
      if ((e as { status?: number }).status === 401) sessionDied();
    },
  });
  // 401 from any BACKGROUND revalidation (focus/online/mutate — paths that
  // swallow errors by design): a tab left open through a logout, password
  // change or deactivation learns its session is dead on the next focus.
  useEffect(() => {
    onAuthFailure(sessionDied);
    return () => onAuthFailure(null);
  }, []);
  const me = data?.user ?? null;
  const value = useMemo<SessionValue>(() => ({ me, loading, isAdmin: me?.role === "admin", error: !me && !!error, refresh }), [me, loading, error, refresh]);

  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}
