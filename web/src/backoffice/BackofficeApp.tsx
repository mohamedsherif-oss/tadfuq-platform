import { createContext, useContext } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import { useLoad } from '../shared/api';
import type { Auth } from '../shared/auth';
import { useI18n } from '../shared/i18n';
import { AuthGate, Centered, Layout, type NavItem } from '../shared/shell';
import { Button, ErrorBanner, Loading } from '../shared/ui';
import { AccountingPage } from './AccountingPage';
import { ApplicationDetailPage } from './ApplicationDetailPage';
import { ApplicationsPage } from './ApplicationsPage';
import { ApprovalsPage } from './ApprovalsPage';
import { AuditPage } from './AuditPage';
import { CollectionsPage } from './CollectionsPage';
import { CompliancePage } from './CompliancePage';
import { FundingPage } from './FundingPage';
import { PayoutsPage } from './PayoutsPage';

interface StaffMe { subject: string; username?: string; roles: string[]; permissions: string[] }
const Ctx = createContext<{ me: StaffMe; can: (p: string) => boolean } | null>(null);
export const useStaff = () => useContext(Ctx)!;

/** Back office (staff realm): each page and action shows only to roles that may use it; the API checks again. */
export function BackofficeApp() {
  return <AuthGate realm="staff">{(auth) => <Signed auth={auth} />}</AuthGate>;
}

const PAGES: (NavItem & { perm: string; el: () => React.ReactNode })[] = [
  { to: '/approvals', label: 'bo.approvals', perm: 'approvals.read', el: () => <ApprovalsPage /> },
  { to: '/applications', label: 'bo.applications', perm: 'applications.read', el: () => <ApplicationsPage /> },
  { to: '/payouts', label: 'bo.payouts', perm: 'advances.read', el: () => <PayoutsPage /> },
  { to: '/collections', label: 'bo.collections', perm: 'advances.read', el: () => <CollectionsPage /> },
  { to: '/funding', label: 'bo.funding', perm: 'funding.read', el: () => <FundingPage /> },
  { to: '/accounting', label: 'bo.accounting', perm: 'accounting.read', el: () => <AccountingPage /> },
  { to: '/compliance', label: 'bo.compliance', perm: 'complaints.read', el: () => <CompliancePage /> },
  { to: '/audit', label: 'bo.audit', perm: 'audit.read', el: () => <AuditPage /> },
];

function Signed({ auth }: { auth: Auth }) {
  const { t } = useI18n();
  const me = useLoad((api) => api.get<StaffMe>('/me'));
  if (me.error) return <Centered><ErrorBanner error={me.error} /><Button variant="ghost" onClick={auth.signOut}>{t('nav.signOut')}</Button></Centered>;
  if (!me.data) return <Centered><Loading /></Centered>;
  const can = (p: string) => me.data!.permissions.includes(p);
  const pages = PAGES.filter((p) => can(p.perm));
  return (
    <Ctx.Provider value={{ me: me.data, can }}>
      <Layout area="area.staff" nav={pages} user={`${auth.displayName ?? me.data.username ?? ''} · ${me.data.roles.join(', ')}`} onSignOut={auth.signOut}>
        <Routes>
          {pages.map((p) => <Route key={p.to} path={p.to} element={p.el()} />)}
          {can('applications.read') && <Route path="/applications/:smeId" element={<ApplicationDetailPage />} />}
          <Route path="*" element={pages[0] ? <Navigate to={pages[0].to} replace /> : <p>{t('error.forbidden')}</p>} />
        </Routes>
      </Layout>
    </Ctx.Provider>
  );
}
