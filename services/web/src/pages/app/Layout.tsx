import { useEffect, type ReactNode } from 'react';
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useI18n, ltr } from '../../i18n';
import { useSession } from '../../session';
import { DemoRibbon, Icon, LangToggle, Loading, Logo, useLoad } from '../../components/ui';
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

  const links: { to: string; label: string; icon: ReactNode; end?: boolean; show: boolean; group: 'fin' | 'tre' | 'co' }[] = [
    { to: '/app', end: true, label: t('pHome'), icon: <Icon.home />, show: active, group: 'fin' },
    { to: '/app/application', label: t('pApplication'), icon: <Icon.clip />, show: !active, group: 'fin' },
    { to: '/app/invoices', label: t('pInvoices'), icon: <Icon.doc />, show: Boolean(sme), group: 'fin' },
    { to: '/app/advances', label: t('pAdvances'), icon: <Icon.cash />, show: active, group: 'fin' },
    { to: '/app/cashflow', label: t('pCashflow'), icon: <Icon.chart />, show: active, group: 'tre' },
    { to: '/app/suppliers', label: t('pSuppliers'), icon: <Icon.send />, show: active, group: 'tre' },
    { to: '/app/advisory', label: t('pAdvisory'), icon: <Icon.scale />, show: Boolean(sme), group: 'tre' },
    { to: '/app/account', label: t('pAccount'), icon: <Icon.user />, show: true, group: 'co' },
    { to: '/app/activity', label: t('pActivity'), icon: <Icon.list />, show: Boolean(sme), group: 'co' },
  ];
  const groups = [['fin', t('navFinancing')], ['tre', t('navTreasury')], ['co', t('navCompany')]] as const;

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
            {groups.map(([g, label]) => {
              const items = links.filter((l) => l.show && l.group === g);
              if (!items.length) return null;
              return (
                <div key={g} className="nav-group">
                  <span className="nav-h">{label}</span>
                  {items.map((l) => <NavLink key={l.to} to={l.to} end={l.end} className={({ isActive }) => (isActive ? 'active' : '')}>{l.icon}{l.label}</NavLink>)}
                </div>
              );
            })}
          </nav>
          <div className="co">
            <span>{s.me.user.fullName || s.me.user.mobile}</span>
            <button className="btn sm link" onClick={async () => { await s.signOut(); nav('/'); }}>{t('signOut')}</button>
          </div>
        </aside>
        <div className="workspace">
          <header className="appbar">
            <div className="entity">
              <b>{sme?.legalName ?? s.me.user.mobile}</b>
              {sme && <span>{t('taxNoShort')} <span className="num">{ltr(sme.taxRegistrationNo)}</span>{sme.terms && <> · {t(sme.terms.model === 'advance' ? 'model_advance' : 'model_factoring')}</>}{sme.status && <> · {tk(`co_${sme.status}`)}</>}</span>}
            </div>
            <div className="row"><LangToggle /></div>
          </header>
          {active && <FacilityBar />}
          <main className="main"><Outlet /></main>
        </div>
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

/** Facility summary shown above every page of an active company: limit, utilisation, availability, next repayment. */
function FacilityBar() {
  const { t, money, date, pct } = useI18n();
  const loc = useLocation();
  const h = useLoad(() => api.home(), [loc.pathname, loc.key]);
  const reload = h.reload;
  useEffect(() => {
    const on = () => void reload();
    window.addEventListener('tadfuq:refresh', on);
    return () => window.removeEventListener('tadfuq:refresh', on);
  }, [reload]);
  const d = h.data;
  if (!d) return <div className="facility skeleton" aria-hidden="true" />;
  const used = d.limit ? Math.min(1, d.used / d.limit) : 0;
  const n = d.nextRepayment;
  return (
    <section className="facility" aria-label={t('facility')}>
      <div className="fac-cell"><span>{t('facLimit')}</span><b className="num">{money(d.limit)}</b></div>
      <div className="fac-cell"><span>{t('facUsed')}</span><b className="num">{money(d.used)}</b></div>
      <div className="fac-cell"><span>{t('facAvailable')}</span><b className={`num ${d.paused ? 'bad' : ''}`}>{d.paused ? t('facPaused') : money(d.available)}</b></div>
      <div className="fac-cell fac-bar"><span>{t('facUtil', { pct: pct(Math.round(used * 100) * 100) })}</span><div className="limitbar"><i style={{ width: `${used * 100}%` }} /></div></div>
      <div className="fac-cell"><span>{t('kNext')}</span>{n
        ? <b className={`num ${n.dueToday > 0 ? 'bad' : ''}`}>{money(n.dueToday > 0 ? n.dueToday : n.amount)} <small>· {date(n.date)}</small></b>
        : <b className="soft">{t('kNone')}</b>}</div>
    </section>
  );
}
