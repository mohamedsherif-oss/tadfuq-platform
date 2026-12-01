import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { I18nProvider } from './i18n';
import { SessionProvider, useSession } from './session';
import { Loading, ToastProvider } from './components/ui';
import { Landing } from './pages/Public';
import { Login, Register, VerifyOtp } from './pages/Auth';
import { CompanyStep, ConnectStep, DoneStep, IdentityStep } from './pages/onboarding/Onboarding';
import { AppLayout } from './pages/app/Layout';
import { Dashboard } from './pages/app/Dashboard';
import { Invoices } from './pages/app/Invoices';
import { FinancingDetail, FinancingList } from './pages/app/Financing';
import { Suppliers } from './pages/app/Suppliers';
import { Activity, Settings } from './pages/app/Other';

function Routed() {
  const s = useSession();
  if (!s.ready) return <Loading />;
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/register" element={<Register />} />
      <Route path="/verify" element={<VerifyOtp />} />
      <Route path="/login" element={<Login />} />
      <Route path="/onboarding/company" element={<CompanyStep />} />
      <Route path="/onboarding/identity" element={<IdentityStep />} />
      <Route path="/onboarding/connect" element={<ConnectStep />} />
      <Route path="/onboarding/done" element={<DoneStep />} />
      <Route path="/app" element={<AppLayout />}>
        <Route index element={<Dashboard />} />
        <Route path="invoices" element={<Invoices />} />
        <Route path="financing" element={<FinancingList />} />
        <Route path="financing/:id" element={<FinancingDetail />} />
        <Route path="suppliers" element={<Suppliers />} />
        <Route path="activity" element={<Activity />} />
        <Route path="settings" element={<Settings />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export function App() {
  return (
    <I18nProvider>
      <ToastProvider>
        <BrowserRouter>
          <SessionProvider>
            <Routed />
          </SessionProvider>
        </BrowserRouter>
      </ToastProvider>
    </I18nProvider>
  );
}
