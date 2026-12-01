import { useCallback, useEffect, useState } from 'react';
import { Navigate, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { api } from '../../api';
import { useI18n } from '../../i18n';
import { nextOnboardingPath, useSession } from '../../session';
import { DemoRibbon, Icon, LangToggle, Loading, Logo } from '../../components/ui';

/** Loads data for a page; `reload` re-runs it. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(fn, deps);
  const reload = useCallback(async () => {
    setLoading(true);
    try { setData(await run()); setError(undefined); } catch (e) { setError(e); } finally { setLoading(false); }
  }, [run]);
  useEffect(() => { void reload(); }, [reload]);
  return { data, error, loading, reload, setData };
}

export function AppLayout() {
  const { t, lang } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const offers = useLoad(() => (s.sme ? api.factoringList(s.sme.id) : Promise.resolve([])), [s.sme?.id]);

  if (!s.ready) return <Loading />;
  if (!s.sme) return <Navigate to={s.token ? '/onboarding/company' : '/'} replace />;
  const next = nextOnboardingPath(s.sme);
  if (next !== '/app') return <Navigate to={next} replace />;
  const openOffers = offers.data?.filter((r) => r.status === 'offered').length ?? 0;

  const links = [
    { to: '/app', end: true, label: t('navDashboard'), icon: <Icon.chart /> },
    { to: '/app/invoices', label: t('navInvoices'), icon: <Icon.doc /> },
    { to: '/app/financing', label: t('navFinancing'), icon: <Icon.cash />, count: openOffers },
    { to: '/app/suppliers', label: t('navSuppliers'), icon: <Icon.send /> },
    { to: '/app/activity', label: t('navActivity'), icon: <Icon.list /> },
    { to: '/app/settings', label: t('navSettings'), icon: <Icon.gear /> },
  ];

  return (
    <>
      <DemoRibbon />
      <div className="app">
        <aside className="side">
          <Logo light to="/app" />
          <nav className="nav" aria-label="Main">
            {links.map((l) => (
              <NavLink key={l.to} to={l.to} end={l.end} className={({ isActive }) => (isActive ? 'active' : '')}>
                {l.icon}{l.label}{l.count ? <span className="count">{l.count}</span> : null}
              </NavLink>
            ))}
          </nav>
          <div className="co">
            <div><b>{s.sme.legalName}</b>{s.user?.fullName}</div>
            <span className="small">{t('synced', { time: new Date().toLocaleTimeString(lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { hour: '2-digit', minute: '2-digit' }) })}</span>
            <div className="row">
              <LangToggle light />
              <button className="btn sm link" onClick={() => { s.signOut(); nav('/'); }}>{t('signOut')}</button>
            </div>
          </div>
        </aside>
        <main className="main">
          <Outlet context={{ refreshOffers: offers.reload }} />
        </main>
      </div>
    </>
  );
}

export function PageTop({ title, sub, children }: { title: string; sub?: string; children?: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="top">
      <div className="stack" style={{ gap: 6 }}>
        <h1>{title}</h1>
        {sub && <p className="sub">{sub}</p>}
      </div>
      <div className="row">
        {children}
        <span className="mobile-only"><LangToggle /></span>
        <span className="sr-only">{t('brand')}</span>
      </div>
    </div>
  );
}
