import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, setToken, setUnauthorizedHandler, type Me } from './api';

// The signed-in customer. The token is kept in the browser so a refresh doesn't
// sign out; the API ends sessions after 30 minutes without activity, and the
// portal warns a minute before ("Still there?").

interface Session {
  token?: string;
  me?: Me;
  ready: boolean;
  /** Where the demo inbox looks: the signed-in mobile, or the number being signed in. */
  inboxTo?: string;
  setInboxTo: (to?: string) => void;
  begin: (token: string, me?: Me) => Promise<Me | undefined>;
  refresh: () => Promise<Me | undefined>;
  signOut: () => Promise<void>;
  touch: () => void;
  idleWarning: boolean;
}

const KEY = 'tadfuq.token';
const IDLE_MS = 30 * 60_000;
const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [token, setTok] = useState<string | undefined>(() => { try { return localStorage.getItem(KEY) ?? undefined; } catch { return undefined; } });
  const [me, setMe] = useState<Me>();
  const [ready, setReady] = useState(false);
  const [inboxTo, setInboxTo] = useState<string>();
  const [idleWarning, setIdleWarning] = useState(false);
  const lastActive = useRef(Date.now());

  const store = useCallback((t?: string) => {
    setToken(t); setTok(t);
    try { if (t) localStorage.setItem(KEY, t); else localStorage.removeItem(KEY); } catch { /* storage unavailable */ }
  }, []);

  const clear = useCallback(() => { store(undefined); setMe(undefined); setIdleWarning(false); }, [store]);

  useEffect(() => { setUnauthorizedHandler(clear); }, [clear]);

  const refresh = useCallback(async () => {
    try { const m = await api.me(); setMe(m); setInboxTo(m.user.mobile); return m; } catch { clear(); return undefined; }
  }, [clear]);

  useEffect(() => {
    setToken(token);
    (async () => { if (token) await refresh(); setReady(true); })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Idle timer: warn at 29 minutes, sign out at 30 (full sessions only).
  useEffect(() => {
    if (!token || me?.scope !== 'full') return;
    const mark = () => { lastActive.current = Date.now(); };
    window.addEventListener('pointerdown', mark);
    window.addEventListener('keydown', mark);
    const id = window.setInterval(() => {
      const idle = Date.now() - lastActive.current;
      if (idle > IDLE_MS) { void api.logout().catch(() => undefined); clear(); }
      else setIdleWarning(idle > IDLE_MS - 60_000);
    }, 5_000);
    return () => { window.removeEventListener('pointerdown', mark); window.removeEventListener('keydown', mark); window.clearInterval(id); };
  }, [token, me?.scope, clear]);

  const value = useMemo<Session>(() => ({
    token, me, ready, inboxTo, setInboxTo, idleWarning,
    begin: async (t, m) => { store(t); lastActive.current = Date.now(); if (m) { setMe(m); setInboxTo(m.user.mobile); return m; } return refresh(); },
    refresh,
    signOut: async () => { try { await api.logout(); } catch { /* already gone */ } clear(); },
    touch: () => { lastActive.current = Date.now(); setIdleWarning(false); void api.me().catch(() => undefined); },
  }), [token, me, ready, inboxTo, idleWarning, store, refresh, clear]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside provider');
  return v;
}

/** Where a signed-in customer belongs right now. */
export function landingFor(me?: Me): string {
  if (!me) return '/signin';
  if (me.scope === 'setup') return '/setup';
  const s = me.sme;
  if (!s || s.status === 'draft' || s.status === 'in_review' || s.status === 'declined') return '/app/application';
  return '/app';
}

/** Forecast settings, kept per company in the browser. */
export interface CashSettings { minBuffer: number; recurring: { name: string; amount: number; day_of_month: number }[] }
export function loadCash(smeId: string, defaults: CashSettings): CashSettings {
  try { const v = localStorage.getItem(`tadfuq.cash.${smeId}`); return v ? JSON.parse(v) : defaults; } catch { return defaults; }
}
export function saveCash(smeId: string, s: CashSettings) {
  try { localStorage.setItem(`tadfuq.cash.${smeId}`, JSON.stringify(s)); } catch { /* storage unavailable */ }
}
