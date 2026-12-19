import { useState } from 'react';
import { Link } from 'react-router';
import { useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Badge, DateText, ErrorBanner, Page, Table, Tabs } from '../shared/ui';

interface Application { smeId: string; legalName: string; taxRegistrationNo: string; status: string; submittedAt?: string; blocking: string[];
  steps: { eta: { proposedLimit?: number; turnover12mPiastres?: number; monthsHistory?: number } } }
interface ReviewDue { smeId: string; legalName?: string; reviewDueOn?: string }

export function ApplicationsPage() {
  const { t, label, money } = useI18n();
  const [status, setStatus] = useState('in_review');
  const list = useLoad((a) => a.get<Application[]>(`/applications?status=${status}`), [status]);
  const due = useLoad((a) => a.get<ReviewDue[]>('/credit/reviews-due').catch(() => [] as ReviewDue[]));
  return (
    <Page title={t('bo.applications')} subtitle={t('bo.applicationsHelp')}>
      <Tabs value={status} onChange={setStatus} tabs={['in_review', 'draft', 'active', 'suspended', 'declined'].map((s) => ({ key: s, label: label(s) }))} />
      <ErrorBanner error={list.error} />
      <Table rows={list.data} rowKey={(a) => a.smeId} columns={[
        { header: t('bo.company'), render: (a) => <Link to={`/applications/${a.smeId}`}>{a.legalName}</Link> },
        { header: t('pay.taxNo'), render: (a) => <span dir="ltr">{a.taxRegistrationNo}</span> },
        { header: t('bo.proposedLimit'), align: 'end', render: (a) => money(a.steps.eta.proposedLimit) },
        { header: t('bo.submitted'), render: (a) => <DateText iso={a.submittedAt} /> },
        { header: t('bo.missing'), render: (a) => a.blocking.map((b) => label(`step_${b}`)).join(', ') },
        { header: t('common.status'), render: (a) => <Badge code={a.status} /> },
        { header: '', render: (a) => <Link className="btn ghost" to={`/applications/${a.smeId}`}>{t('bo.open')}</Link> },
      ]} />
      {!!due.data?.length && (
        <>
          <h2>{t('bo.reviewsDue')}</h2>
          <Table rows={due.data} rowKey={(r) => r.smeId} columns={[
            { header: t('bo.company'), render: (r) => <Link to={`/applications/${r.smeId}`}>{r.legalName ?? r.smeId}</Link> },
            { header: t('home.reviewDueShort'), render: (r) => <DateText iso={r.reviewDueOn} /> },
          ]} />
        </>
      )}
    </Page>
  );
}
