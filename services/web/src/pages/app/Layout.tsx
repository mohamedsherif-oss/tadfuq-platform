import { useEffect, type ReactNode } from 'react';
import { Navigate, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useI18n } from '../../i18n';
import { useSession } from '../../session';
import { DemoRibbon, Icon, LangToggle, Loading, Logo } from '../../components/ui';
import { api } from '../../api';

export function AppLayout() {
  const { t, tk, lang } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  if (!s.ready) return <Loading />;
  if (!s.me) return <Navigate to="/signin" replace />;
  if (s.me.scope !== 'full') return <Navigate to="/setup" replace />;
  const sme = s.me.sme;
  const active = sme?.status === 'active' || sme?.status === 'suspended';

  const links: { to: string; label: string; icon: ReactNode; end?: boolean; show: boolean }[] = [
    { to: '/app', end: true, label: t('pHome'), icon: <Icon.home />, show: active },
    { to: '/app/application', label: t('pApplication'), icon: <Icon.clip />, show: !active },
    { to: '/app/invoices', label: t('pInvoices'), icon: <Icon.doc />, show: Boolean(sme) },
    { to: '/app/advances', label: t('pAdvances'), icon: <Icon.cash />, show: active },
    { to: '/app/cashflow', label: t('pCashflow'), icon: <Icon.chart />, show: active },
    { to: '/app/suppliers', label: t('pSuppliers'), icon: <Icon.send />, show: active },
    { to: '/app/advisory', label: t('pAdvisory'), icon: <Icon.scale />, show: Boolean(sme) },
    { to: '/app/account', label: t('pAccount'), icon: <Icon.user />, show: true },
    { to: '/app/activity', label: t('pActivity'), icon: <Icon.list />, show: Boolean(sme) },
  ];

  return (
    <>
      <DemoRibbon />
      {s.idleWarning && (
        <div className="sheet" role="alertdialog" aria-modal="true">
          <div className="dialog" style={{ width: 'min(420px,100%)' }}>
            <h2>{t('stillThere')}</h2><p>{t('stillThereText')}</p>
            <button className="btn" onClick={s.touch}>{t('stayIn')}</button>
          </div>
        </div>
      )}
      <div className="app">
        <aside className="side">
          <Logo light to={active ? '/app' : '/app/application'} />
          <nav className="nav" aria-label="Main">
            {links.filter((l) => l.show).map((l) => (
              <NavLink key={l.to} to={l.to} end={l.end} className={({ isActive }) => (isActive ? 'active' : '')}>{l.icon}{l.label}</NavLink>
            ))}
          </nav>
          <div className="co">
            <div><b>{sme?.legalName ?? s.me.user.mobile}</b>{s.me.user.fullName}</div>
            {sme?.status && <span className="small">{tk(`co_${sme.status}`)}</span>}
            <div className="row">
              <LangToggle light />
              <button className="btn sm link" onClick={async () => { await s.signOut(); nav('/'); }}>{t('signOut')}</button>
            </div>
          </div>
        </aside>
        <main className="main">
          <span className="mobile-only row" style={{ justifyContent: 'flex-end' }}><LangToggle /></span>
          <Outlet />
        </main>
      </div>
      <SyncLang lang={lang} />
    </>
  );
}

/** Saves the language to the profile so SMS messages follow it. */
function SyncLang({ lang }: { lang: string }) {
  const s = useSession();
  const current = s.me?.user.lang;
  useEffect(() => {
    if (current && current !== lang) void api.setLang(lang).then(() => s.refresh()).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang, current]);
  return null;
}

export function PageTop({ title, sub, children }: { title: string; sub?: string; children?: ReactNode }) {
  return (
    <div className="top">
      <div className="stack" style={{ gap: 6 }}><h1>{title}</h1>{sub && <p className="sub">{sub}</p>}</div>
      {children && <div className="row">{children}</div>}
    </div>
  );
}
