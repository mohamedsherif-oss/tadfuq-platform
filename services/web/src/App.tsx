import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useEffect } from 'react';
import { I18nProvider } from './i18n';
import { SessionProvider, useSession } from './session';
import { Loading, ToastProvider } from './components/ui';
import { DemoProvider } from './components/Demo';
import { About, AdvisoryPage, Faq, Home as Site, HowItWorks, Legal, Pricing, PublicComplaint, Security } from './pages/site/Site';
import { Forgot, Setup, SignIn, SmsSignIn } from './pages/auth/Auth';
import { Application } from './pages/apply/Application';
import { AppLayout } from './pages/app/Layout';
import { Home, Invoices } from './pages/app/Home';
import { Finance } from './pages/app/Finance';
import { AdvancePage, AdvancesList } from './pages/app/Advances';
import { CashFlow, Suppliers } from './pages/app/CashSuppliers';
import { Account, Activity, PortalAdvisory } from './pages/app/Account';

function ScrollTop() {
  const { pathname } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  return null;
}

function Routed() {
  const s = useSession();
  if (!s.ready) return <Loading />;
  return (
    <>
      <ScrollTop />
      <Routes>
        <Route path="/" element={<Site />} />
        <Route path="/how-it-works" element={<HowItWorks />} />
        <Route path="/pricing" element={<Pricing />} />
        <Route path="/faq" element={<Faq />} />
        <Route path="/security" element={<Security />} />
        <Route path="/advisory" element={<AdvisoryPage />} />
        <Route path="/contact" element={<About />} />
        <Route path="/complaints" element={<PublicComplaint />} />
        <Route path="/legal" element={<Legal />} />
        <Route path="/signin" element={<SignIn />} />
        <Route path="/signin/sms" element={<SmsSignIn />} />
        <Route path="/signin/forgot" element={<Forgot />} />
        <Route path="/setup" element={<Setup />} />
        <Route path="/app" element={<AppLayout />}>
          <Route index element={<Home />} />
          <Route path="application" element={<Application />} />
          <Route path="invoices" element={<Invoices />} />
          <Route path="finance" element={<Finance />} />
          <Route path="advances" element={<AdvancesList />} />
          <Route path="advances/:id" element={<AdvancePage />} />
          <Route path="cashflow" element={<CashFlow />} />
          <Route path="suppliers" element={<Suppliers />} />
          <Route path="advisory" element={<PortalAdvisory />} />
          <Route path="account" element={<Account />} />
          <Route path="activity" element={<Activity />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  );
}

export function App() {
  return (
    <I18nProvider>
      <ToastProvider>
        <BrowserRouter>
          <SessionProvider>
            <DemoProvider>
              <Routed />
            </DemoProvider>
          </SessionProvider>
        </BrowserRouter>
      </ToastProvider>
    </I18nProvider>
  );
}
