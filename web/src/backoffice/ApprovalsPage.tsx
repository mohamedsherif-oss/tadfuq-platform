import { useState } from 'react';
import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Button, DateText, ErrorBanner, Notice, Page, Table, useAction } from '../shared/ui';
import { useStaff } from './BackofficeApp';

interface Approval { id: string; kind: string; entity: string; entityId: string; payload: Record<string, unknown>; makerId: string; makerAt: string }

/** Maker-checker queue: everything waiting for a second person. The API refuses the maker and roles without the checker permission. */
export function ApprovalsPage() {
  const { t, label } = useI18n();
  const { me } = useStaff();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<Approval[]>('/approvals'));
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const decide = (a: Approval, decision: 'approve' | 'reject') => act.run(async () => {
    await api.post(`/approvals/${a.id}/decide`, { decision, reason: reasons[a.id] || undefined }); await list.reload();
  }, t(decision === 'approve' ? 'bo.approved' : 'bo.rejected'));
  return (
    <Page title={t('bo.approvals')} subtitle={t('bo.approvalsHelp')}>
      <ErrorBanner error={list.error ?? act.error} />
      <Notice text={act.notice} />
      <Table rows={list.data} rowKey={(a) => a.id} empty={t('bo.noApprovals')} columns={[
        { header: t('bo.kind'), render: (a) => label(`kind_${a.kind}`) },
        { header: t('bo.details'), render: (a) => <Summary a={a} /> },
        { header: t('bo.maker'), render: (a) => <>{a.makerId}<br /><small className="muted"><DateText iso={a.makerAt} /></small></> },
        { header: '', render: (a) => a.makerId === me.subject ? <small className="muted">{t('bo.yours')}</small> : (
          <span className="actions">
            <Button variant="secondary" busy={act.busy} onClick={() => decide(a, 'approve')}>{t('common.approve')}</Button>
            <input aria-label={t('bo.reason')} placeholder={t('bo.reason')} value={reasons[a.id] ?? ''} onChange={(e) => setReasons({ ...reasons, [a.id]: e.target.value })} />
            <Button variant="danger" disabled={!reasons[a.id]} busy={act.busy} onClick={() => decide(a, 'reject')}>{t('common.reject')}</Button>
          </span>
        ) },
      ]} />
    </Page>
  );
}

/** A short, readable line for what is being approved. */
function Summary({ a }: { a: Approval }) {
  const p = a.payload;
  const parts = Object.entries(p)
    .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
    .slice(0, 5)
    .map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`);
  return <small><code>{a.entity}</code> {parts.join(' · ')}</small>;
}
