import { useEffect, useMemo, useState } from 'react';
import { api } from './api';
import { clean, Logo, ToastProvider, useToast } from './components/ui';
import { I18nContext, makeI18n, useI18n, type Key, type Lang } from './i18n';
import { CashFlow } from './pages/CashFlow';
import { Financing } from './pages/Financing';
import { Invoices } from './pages/Invoices';
import { Ops } from './pages/Ops';
import { Suppliers } from './pages/Suppliers';
import { addDays, DataProvider, isActiveFinancing, isOpenPayable, isOpenReceivable, useData } from './store';

type Route =
  | { app: 'sme'; page: 'cash' | 'invoices' | 'suppliers' | 'financing' }
  | { app: 'ops'; page: 'queue' | 'decisions'; id?: string };

function parse(hash: string): Route {
  const [a, b] = hash.replace(/^#\/?/, '').split('/');
  if (a === 'ops') return b === 'decisions' ? { app: 'ops', page: 'decisions' } : { app: 'ops', page: 'queue', id: b || undefined };
  if (a === 'invoices' || a === 'suppliers' || a === 'financing') return { app: 'sme', page: a };
  return { app: 'sme', page: 'cash' };
}

function useRoute() {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const on = () => { setRoute(parse(location.hash)); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

const storedLang = (): Lang => {
  try { return localStorage.getItem('tadfuq-lang') === 'ar' ? 'ar' : 'en'; } catch { return 'en'; }
};

export function App() {
  const [lang, setLang] = useState<Lang>(storedLang);
  const i18n = useMemo(() => makeI18n(lang), [lang]);
  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    document.title = lang === 'ar' ? 'تدفق' : 'Tadfuq';
    try { localStorage.setItem('tadfuq-lang', lang); } catch { /* private mode: language just isn't remembered */ }
  }, [lang]);

  return (
    <I18nContext.Provider value={i18n}>
      <ToastProvider>
        <DataProvider>
          <Shell onToggleLang={() => setLang(lang === 'ar' ? 'en' : 'ar')} />
        </DataProvider>
      </ToastProvider>
    </I18nContext.Provider>
  );
}

function Shell({ onToggleLang }: { onToggleLang: () => void }) {
  const { t, dateTime } = useI18n();
  const { data, error, refresh } = useData();
  const toast = useToast();
  const route = useRoute();
  const [syncedAt, setSyncedAt] = useState(() => new Date().toISOString());
  const [syncing, setSyncing] = useState(false);

  const sync = async () => {
    if (!data) return;
    setSyncing(true);
    try {
      const r = await api.syncInvoices(data.sme.id, addDays(data.meta.today, -400), data.meta.today);
      setSyncedAt(new Date().toISOString());
      toast(t('syncDone', { n: r.created }));
      await refresh();
    } finally { setSyncing(false); }
  };
  const reset = async () => {
    await api.resetDemo();
    location.hash = route.app === 'ops' ? '#/ops' : '#/cash';
    await refresh();
    toast(t('resetDone'));
  };

  const nInv = data ? data.invoices.filter((i) => isOpenReceivable(i) && !isActiveFinancing(i) && data.assessments[i.id]?.eligible).length : 0;
  const nPay = data ? data.invoices.filter((i) => isOpenPayable(i) && !data.payments.some((p) => p.etaInvoiceUuid === i.etaUuid && p.status !== 'pending_approval')).length : 0;
  const nQueue = data ? data.requests.filter((r) => r.kind === 'factoring' && r.status === 'accepted').length : 0;

  const smeNav: [Route['page'], Key, number][] = [['cash', 'navCash', 0], ['invoices', 'navInvoices', nInv], ['suppliers', 'navSuppliers', nPay], ['financing', 'navFinancing', 0]];
  const opsNav: [Route['page'], Key, number][] = [['queue', 'navQueue', nQueue], ['decisions', 'navDecisions', 0]];

  return (
    <div className="app">
      <aside className={`side ${route.app === 'ops' ? 'ops' : ''}`}>
        <div className="brand"><Logo /><span>{t('brand')}<small>{route.app === 'ops' ? t('modeOps') : t('modeSme')}</small></span></div>
        <nav className="modes" aria-label="App">
          <a href="#/cash" aria-current={route.app === 'sme' ? 'page' : undefined}>{t('modeSme')}</a>
          <a href="#/ops" aria-current={route.app === 'ops' ? 'page' : undefined}>{t('modeOps')}</a>
        </nav>
        <nav className="nav" aria-label="Main">
          {(route.app === 'sme' ? smeNav : opsNav).map(([page, key, count]) => (
            <a key={page} href={route.app === 'ops' ? (page === 'queue' ? '#/ops' : '#/ops/decisions') : `#/${page}`} aria-current={route.page === page ? 'page' : undefined}>
              {t(key)}{count > 0 && <span className="count">{count}</span>}
            </a>
          ))}
        </nav>
        {data && (
          <div className="co">
            {route.app === 'ops'
              ? <><b>{t('analyst').split(' · ')[0]}</b>{t('analyst').split(' · ')[1]}</>
              : <><b>{clean(data.sme.legalName)}</b>{t('taxNo', { n: data.sme.taxRegistrationNo })} · {t('kycVerified')}</>}
          </div>
        )}
      </aside>
      <main>
        <div className="top">
          <div className="sync">
            <span className="dot" />{t('synced')} · {dateTime(syncedAt)}
            {route.app === 'sme' && <button className="linkbtn" type="button" onClick={sync} disabled={syncing || !data}>{syncing ? t('syncing') : t('syncNow')}</button>}
            <span className="tag">{t('demoTag')}</span>
          </div>
          <div className="row">
            <button className="btn ghost small" type="button" onClick={onToggleLang} lang={t('switchLang') === 'English' ? 'en' : 'ar'}>{t('switchLang')}</button>
            {data?.meta.demo && <button className="btn ghost small" type="button" onClick={reset}>{t('resetDemo')}</button>}
          </div>
        </div>

        {error && !data && (
          <div className="center">
            <p className="banner">{t('loadFailed')}<br /><span className="mono">{error}</span></p>
            <button className="btn" type="button" onClick={refresh}>{t('retry')}</button>
          </div>
        )}
        {!data && !error && <div className="center note">{t('loading')}</div>}
        {data && route.app === 'sme' && route.page === 'cash' && <CashFlow />}
        {data && route.app === 'sme' && route.page === 'invoices' && <Invoices />}
        {data && route.app === 'sme' && route.page === 'suppliers' && <Suppliers />}
        {data && route.app === 'sme' && route.page === 'financing' && <Financing />}
        {data && route.app === 'ops' && <Ops view={route.page} selectedId={route.id} />}
      </main>
    </div>
  );
}
