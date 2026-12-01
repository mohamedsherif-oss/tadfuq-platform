import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, setAuth, type Sme, type User } from './api';

// Who is signed in, and which company they are working on. Kept in the browser
// so a refresh does not sign the presenter out (the API keeps sessions in memory).

interface Stored { token?: string; user?: Pick<User, 'id' | 'fullName' | 'email' | 'mobile'>; smeId?: string; demo?: boolean }
interface Session extends Stored {
  sme?: Sme;
  ready: boolean;
  signIn: (token: string, user: User) => Promise<void>;
  enterDemo: () => Promise<void>;
  setSme: (sme: Sme) => void;
  refreshSme: () => Promise<Sme | undefined>;
  signOut: () => void;
}

const KEY = 'tadfuq.session';
const load = (): Stored => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { return {}; } };
const persist = (s: Stored) => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* storage unavailable */ } };
const actorFor = (s: Stored) => (s.user ? `user:${s.user.email}` : s.demo ? 'portal:demo-presenter' : 'portal:anonymous');

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [stored, setStored] = useState<Stored>(() => { const s = load(); setAuth(s.token, actorFor(s)); return s; });
  const [sme, setSmeState] = useState<Sme>();
  const [ready, setReady] = useState(false);

  const update = useCallback((s: Stored) => { setAuth(s.token, actorFor(s)); persist(s); setStored(s); }, []);

  // Restore the company on load. If the API restarted, the stored session is gone: sign out.
  useEffect(() => {
    (async () => {
      try {
        if (stored.token) {
          const me = await api.me();
          if (me.sme) setSmeState(me.sme);
          if (me.sme?.id !== stored.smeId) update({ ...stored, smeId: me.sme?.id });
        } else if (stored.smeId) {
          setSmeState(await api.sme(stored.smeId));
        }
      } catch {
        update({});
      } finally {
        setReady(true);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const value = useMemo<Session>(() => ({
    ...stored, sme, ready,
    signIn: async (token, user) => {
      const next = { token, user: { id: user.id, fullName: user.fullName, email: user.email, mobile: user.mobile }, smeId: user.smeId };
      update(next);
      if (user.smeId) setSmeState(await api.sme(user.smeId)); else setSmeState(undefined);
    },
    enterDemo: async () => {
      const company = await api.demoCompany();
      update({ demo: true, smeId: company.id, user: { id: 'demo', fullName: 'Demo presenter', email: 'demo@tadfuq.test', mobile: '' } });
      setSmeState(company);
    },
    setSme: (s) => { setSmeState(s); update({ ...stored, smeId: s.id }); },
    refreshSme: async () => {
      if (!stored.smeId) return undefined;
      const s = await api.sme(stored.smeId);
      setSmeState(s);
      return s;
    },
    signOut: () => { update({}); setSmeState(undefined); },
  }), [stored, sme, ready, update]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside provider');
  return v;
}

/** Where a signed-in user should be, given how far onboarding has gone. */
export function nextOnboardingPath(sme?: Sme): string {
  if (!sme) return '/onboarding/company';
  if (sme.kycStatus !== 'verified') return '/onboarding/identity';
  if (!sme.etaConnected) return '/onboarding/connect';
  return '/app';
}

/** Forecast settings the SME chose, kept per company in the browser. */
export interface CashSettings { minBuffer: number; recurring: { name: string; amount: number; day_of_month: number }[] }
export function loadCashSettings(smeId: string, defaults: CashSettings): CashSettings {
  try { return JSON.parse(localStorage.getItem(`tadfuq.cash.${smeId}`) ?? '') as CashSettings; } catch { return defaults; }
}
export function saveCashSettings(smeId: string, s: CashSettings) {
  try { localStorage.setItem(`tadfuq.cash.${smeId}`, JSON.stringify(s)); } catch { /* storage unavailable */ }
}
