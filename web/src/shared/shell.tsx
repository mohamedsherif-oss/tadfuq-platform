import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { NavLink } from 'react-router';
import { Api, ApiContext, ApiError } from './api';
import { authMode, devAuth, devPersona, keycloakAuth, setDevPersona, type Auth, type DevPersona } from './auth';
import { LanguageToggle, useI18n, type Key } from './i18n';
import { Button, ErrorBanner, Loading } from './ui';

/** Signs in (Keycloak, or a demo persona in development) and provides the API client. */
export function AuthGate({ realm, children, welcome }: {
  realm: 'customers' | 'staff'; children: (auth: Auth, api: Api) => ReactNode;
  /** Keycloak, customers: what to show when nobody is signed in yet (gets the sign-in action). */
  welcome?: (login: () => void) => ReactNode;
}) {
  const [auth, setAuth] = useState<Auth>();
  const [login, setLogin] = useState<() => void>();
  const [error, setError] = useState<Error>();
  const [tick, setTick] = useState(0);
  const api = useMemo(() => (auth ? new Api(auth) : undefined), [auth]);
  const { t } = useI18n();
  useEffect(() => {
    if (authMode() === 'keycloak') {
      keycloakAuth(realm).then((r) => { if (r.auth) setAuth(r.auth); else setLogin(() => r.login); }, setError);
      return;
    }
    const p = devPersona(realm);
    setAuth(p ? devAuth(realm, p, () => { setAuth(undefined); setTick((x) => x + 1); }) : undefined);
  }, [realm, tick]);
  if (error) return <Centered><ErrorBanner error={error} /></Centered>;
  if (!auth && login) return welcome ? <>{welcome(login)}</> : <Centered><Button onClick={login}>{t('welcome.signIn')}</Button></Centered>;
  if (!auth || !api) return authMode() === 'dev' ? <DevSignIn realm={realm} onPick={(p) => { setDevPersona(realm, p); setTick((x) => x + 1); }} /> : <Centered><Loading /></Centered>;
  return <ApiContext.Provider value={api}>{children(auth, api)}</ApiContext.Provider>;
}

function DevSignIn({ realm, onPick }: { realm: 'customers' | 'staff'; onPick: (p: DevPersona) => void }) {
  const { t } = useI18n();
  const [list, setList] = useState<DevPersona[]>();
  const [error, setError] = useState<Error>();
  useEffect(() => {
    fetch('/api/dev/personas').then(async (r) => {
      if (!r.ok) throw new ApiError(r.status, 'error', t('dev.unavailable'));
      const d = await r.json() as { customers: Record<string, DevPersona>; staff: DevPersona[] };
      setList(realm === 'staff' ? d.staff : Object.values(d.customers));
    }).catch(setError);
  }, [realm, t]);
  return (
    <Centered>
      <div className="card signin">
        <div className="brand big"><Logo /> <span>{t('app.name')}</span></div>
        <h1>{t(realm === 'staff' ? 'dev.titleStaff' : 'dev.title')}</h1>
        <p className="muted">{t('dev.explain')}</p>
        <ErrorBanner error={error} />
        {!list && !error && <Loading />}
        <div className="persona-list">
          {list?.map((p) => (
            <Button key={p.subject} variant="secondary" onClick={() => onPick(p)}>{p.name}{p.roles ? ` · ${p.roles.join(', ')}` : ''}</Button>
          ))}
        </div>
        <div className="actions"><LanguageToggle /></div>
      </div>
    </Centered>
  );
}

export function Centered({ children }: { children: ReactNode }) {
  return <div className="centered">{children}</div>;
}

export function Logo() {
  return (
    <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="var(--brand)" />
      <path d="M6 20c4-8 8 4 12-4s6-2 8-4" stroke="#fff" strokeWidth="3" fill="none" strokeLinecap="round" />
    </svg>
  );
}

/** A menu entry: a translated label, or `text` as given (company names). */
export interface NavItem { to: string; label: Key; text?: string; end?: boolean }

export function Layout({ nav, switcher, user, onSignOut, children, area }: {
  nav: NavItem[]; switcher?: ReactNode; user?: string; onSignOut: () => void; children: ReactNode; area: Key;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  const hasNav = nav.length > 0;
  return (
    <div className="layout">
      <header className="topbar">
        {hasNav && <button className="btn ghost menu" aria-label={t('nav.menu')} aria-expanded={open} aria-controls="side-nav" onClick={() => setOpen(!open)}>☰</button>}
        <div className="brand"><Logo /> <span>{t('app.name')}</span> <small className="muted">{t(area)}</small></div>
        <div className="grow" />
        {switcher}
        <LanguageToggle />
        {user && <span className="user muted">{user}</span>}
        <Button variant="ghost" onClick={onSignOut}>{t('nav.signOut')}</Button>
      </header>
      <div className="body">
        {hasNav && open && <button type="button" className="scrim" aria-label={t('common.close')} onClick={() => setOpen(false)} />}
        {hasNav && (
          <nav id="side-nav" className={open ? 'side open' : 'side'} aria-label={t('nav.main')}>
            <div className="side-head">
              <span className="brand"><Logo /> <span>{t('app.name')}</span></span>
              <button type="button" className="btn ghost" aria-label={t('common.close')} onClick={() => setOpen(false)}>✕</button>
            </div>
            {nav.map((n) => <NavLink key={n.to} to={n.to} end={n.end} onClick={() => setOpen(false)}>{n.text ?? t(n.label)}</NavLink>)}
          </nav>
        )}
        <main>{children}</main>
      </div>
    </div>
  );
}
