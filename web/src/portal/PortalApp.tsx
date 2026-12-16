import { createContext, useContext, useEffect, useState } from 'react';
import { Navigate, Route, Routes, useNavigate, useParams } from 'react-router';
import { ApiError, useApi, useLoad } from '../shared/api';
import type { Auth } from '../shared/auth';
import { useI18n } from '../shared/i18n';
import { AuthGate, Centered, Layout, type NavItem } from '../shared/shell';
import { Button, Card, ErrorBanner, Field, Loading, useAction } from '../shared/ui';
import { AccountPage } from './AccountPage';
import { BankPage } from './BankPage';
import { BuyerPage } from './BuyerPage';
import { CashflowPage } from './sme/CashflowPage';
import { DocumentsPage } from './sme/DocumentsPage';
import { FinancingPage } from './sme/FinancingPage';
import { HomePage } from './sme/HomePage';
import { InvoicesPage } from './sme/InvoicesPage';
import { PaymentsPage } from './sme/PaymentsPage';
import { SupportPage } from './sme/SupportPage';
import { TeamPage } from './sme/TeamPage';
import type { Me } from './types';
import { ApplicationPage, NewApplicationPage } from './onboarding/ApplicationPage';
import { SignUp, Welcome } from './onboarding/SignUp';

const MeCtx = createContext<{ me: Me; reload: () => void } | null>(null);
export const useMe = () => useContext(MeCtx)!;

/** Customer portal: one sign-in, then each company, buyer or partner bank the person belongs to. */
export function PortalApp() {
  return (
    <Routes>
      <Route path="/signup" element={<SignUp />} />
      <Route path="*" element={<AuthGate realm="customers" welcome={(login) => <Welcome onSignIn={login} />}>{(auth) => <Signed auth={auth} />}</AuthGate>} />
    </Routes>
  );
}

function Signed({ auth }: { auth: Auth }) {
  const { t } = useI18n();
  const me = useLoad((api) => api.get<Me>('/me'));
  if (me.error) return <Centered><ErrorBanner error={me.error} /><Button variant="ghost" onClick={auth.signOut}>{t('nav.signOut')}</Button></Centered>;
  if (!me.data) return <Centered><Loading /></Centered>;
  if (!me.data.secondFactor) return <StepUp phoneHint={auth.displayName} onDone={() => void me.reload()} />;
  return (
    <MeCtx.Provider value={{ me: me.data, reload: () => void me.reload() }}>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/sme/:smeId/*" element={<SmeArea auth={auth} />} />
        <Route path="/buyer/:buyerId" element={<Shell auth={auth} area="area.buyer" nav={[]}><BuyerPage /></Shell>} />
        <Route path="/bank/:bankId" element={<Shell auth={auth} area="area.bank" nav={[]}><BankPage /></Shell>} />
        <Route path="/account" element={<Shell auth={auth} area="area.account" nav={[]}><AccountPage /></Shell>} />
        <Route path="/apply" element={<Shell auth={auth} area="area.apply" nav={[]}><NewApplicationPage /></Shell>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </MeCtx.Provider>
  );
}

/** Where to go after sign-in: straight in when the person has one workspace, otherwise a choice. */
function Home() {
  const { me } = useMe();
  const { t, label } = useI18n();
  const nav = useNavigate();
  const places = [
    ...me.companies.map((c) => ({ to: `/sme/${c.smeId}`, name: c.legalName ?? c.smeId, kind: t('area.sme'), status: c.status })),
    ...me.buyers.map((b) => ({ to: `/buyer/${b.counterpartyId}`, name: b.legalName ?? b.counterpartyId, kind: t('area.buyer'), status: b.status })),
    ...me.banks.map((b) => ({ to: `/bank/${b.bankId}`, name: b.name ?? b.bankId, kind: t('area.bank'), status: undefined })),
  ];
  useEffect(() => { if (places.length === 1) nav(places[0].to, { replace: true }); }, [places.length]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Centered>
      <div className="card signin">
        <h1>{t('home.choose')}</h1>
        {!places.length && <p className="muted">{t('home.noneApply')}</p>}
        <div className="persona-list">
          {!me.companies.length && <Button onClick={() => nav('/apply')}>{t('apply.title')}</Button>}
          {places.map((p) => (
            <Button key={p.to} variant="secondary" onClick={() => nav(p.to)}>{p.name} · {p.kind}{p.status ? ` · ${label(p.status)}` : ''}</Button>
          ))}
          <Button variant="ghost" onClick={() => nav('/account')}>{t('nav.account')}</Button>
        </div>
      </div>
    </Centered>
  );
}

function Shell({ auth, area, nav, children }: { auth: Auth; area: Parameters<typeof Layout>[0]['area']; nav: NavItem[]; children: React.ReactNode }) {
  const { me } = useMe();
  const many = me.companies.length + me.buyers.length + me.banks.length > 1;
  const go = useNavigate();
  const { t } = useI18n();
  // Pages outside one company (My account, a new application, Buyer and Bank portals) list every
  // place the person can go, so the menu is never empty.
  const menu: NavItem[] = nav.length ? nav : [
    ...me.companies.map((c) => ({ to: `/sme/${c.smeId}`, label: 'area.sme' as const, text: c.legalName ?? t('area.sme') })),
    ...me.buyers.map((b) => ({ to: `/buyer/${b.counterpartyId}`, label: 'area.buyer' as const, text: `${b.legalName ?? ''} · ${t('area.buyer')}` })),
    ...me.banks.map((b) => ({ to: `/bank/${b.bankId}`, label: 'area.bank' as const, text: `${b.name ?? ''} · ${t('area.bank')}` })),
    ...(me.companies.length ? [] : [{ to: '/apply', label: 'apply.title' as const }]),
    { to: '/account', label: 'nav.account' as const },
  ];
  return (
    <Layout area={area} nav={menu} user={auth.displayName ?? me.username} onSignOut={auth.signOut}
      switcher={many ? <Button variant="ghost" onClick={() => go('/')}>{t('nav.switch')}</Button> : undefined}>
      {children}
    </Layout>
  );
}

function SmeArea({ auth }: { auth: Auth }) {
  const { smeId = '' } = useParams();
  const { me } = useMe();
  const company = me.companies.find((c) => c.smeId === smeId);
  if (!company) return <Navigate to="/" replace />;
  const can = (p: string) => company.permissions?.includes(p) ?? false;
  const base = `/sme/${smeId}`;
  if (company.status === 'draft' || company.status === 'in_review' || company.status === 'declined') {
    return (
      <SmeCtx.Provider value={{ smeId, name: company.legalName ?? '', can, roles: company.roles }}>
        <Shell auth={auth} area="area.apply" nav={[{ to: base, label: 'nav.application', end: true }, { to: '/account', label: 'nav.account' }]}>
          <ApplicationPage smeId={smeId} />
        </Shell>
      </SmeCtx.Provider>
    );
  }
  const nav: NavItem[] = [
    { to: base, label: 'nav.home', end: true },
    { to: `${base}/invoices`, label: 'nav.invoices' },
    { to: `${base}/financing`, label: 'nav.financing' },
    ...(can('supplier_payments.read') ? [{ to: `${base}/payments`, label: 'nav.payments' } as NavItem] : []),
    { to: `${base}/cashflow`, label: 'nav.cashflow' },
    { to: `${base}/documents`, label: 'nav.documents' },
    { to: `${base}/support`, label: 'nav.support' },
    { to: `${base}/team`, label: 'nav.team' },
    { to: '/account', label: 'nav.account' },
  ];
  return (
    <SmeCtx.Provider value={{ smeId, name: company.legalName ?? '', can, roles: company.roles }}>
      <Shell auth={auth} area="area.sme" nav={nav}>
        <Routes>
          <Route index element={<HomePage />} />
          <Route path="invoices" element={<InvoicesPage />} />
          <Route path="financing" element={<FinancingPage />} />
          <Route path="payments" element={<PaymentsPage />} />
          <Route path="cashflow" element={<CashflowPage />} />
          <Route path="documents" element={<DocumentsPage />} />
          <Route path="support" element={<SupportPage />} />
          <Route path="team" element={<TeamPage />} />
        </Routes>
      </Shell>
    </SmeCtx.Provider>
  );
}

const SmeCtx = createContext<{ smeId: string; name: string; can: (p: string) => boolean; roles: string[] } | null>(null);
export const useSme = () => useContext(SmeCtx)!;

/**
 * FRA Decision 140 second step for customers without a passkey: an SMS code plus the
 * phone's location (or a selfie in the mobile app).
 */
function StepUp({ onDone, phoneHint }: { onDone: () => void; phoneHint?: string }) {
  const { t, lang } = useI18n();
  const api = useApi();
  const act = useAction();
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');
  const location = () => new Promise<{ lat: number; lon: number; accuracyM?: number } | undefined>((resolve) => {
    if (!navigator.geolocation) return resolve(undefined);
    navigator.geolocation.getCurrentPosition((p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracyM: p.coords.accuracy }), () => resolve(undefined), { timeout: 10_000 });
  });
  return (
    <Centered>
      <Card title={t('stepup.title')} className="signin">
        <p className="muted">{t('stepup.explain')}</p>
        {phoneHint && <p className="muted">{phoneHint}</p>}
        <ErrorBanner error={act.error} />
        {!sent ? (
          <Button busy={act.busy} onClick={() => act.run(async () => { await api.post('/auth/step-up/start', { method: 'sms_location', lang }); setSent(true); })}>{t('stepup.send')}</Button>
        ) : (
          <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
            const loc = await location();
            if (!loc) throw new ApiError(400, 'location', t('stepup.needLocation'));
            await api.post('/auth/step-up/verify', { code, location: loc });
            onDone();
          }); }}>
            <Field label={t('stepup.code')}>{(id) => <input id={id} inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required dir="ltr" />}</Field>
            <Button type="submit" busy={act.busy}>{t('stepup.verify')}</Button>
          </form>
        )}
      </Card>
    </Centered>
  );
}
