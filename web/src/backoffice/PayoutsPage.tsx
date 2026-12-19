import { useState } from 'react';
import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Badge, Button, DateText, ErrorBanner, Money, MoneyP, Notice, Page, Table, useAction } from '../shared/ui';
import { useStaff } from './BackofficeApp';

interface Batch { id: string; status: string; total: number; preparedBy: string; preparedAt: string; sentAt?: string; items: { kind: string; requestId: string; amountPiastres: number; status?: string; beneficiary: string }[] }
interface Prepared extends Batch { approvalId: string; unfunded: { reference: string; reason: string }[] }

/** Payout batches: finance prepares, a second person approves in Approvals; only then is anything paid. */
export function PayoutsPage() {
  const { t, label } = useI18n();
  const { can } = useStaff();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<Batch[]>('/payout-batches'));
  const [prepared, setPrepared] = useState<Prepared>();
  return (
    <Page title={t('bo.payouts')} subtitle={t('bo.payoutsHelp')} actions={can('payouts.prepare') && (
      <Button busy={act.busy} onClick={() => act.run(async () => { setPrepared(await api.post<Prepared>('/payout-batches', {}, true)); await list.reload(); }, t('bo.batchReady'))}>{t('bo.prepare')}</Button>
    )}>
      <ErrorBanner error={list.error ?? act.error} />
      <Notice text={act.notice} />
      {!!prepared?.unfunded.length && (
        <div className="banner warn"><strong>{t('bo.unfunded')}</strong><ul>{prepared.unfunded.map((u) => <li key={u.reference}><span dir="ltr">{u.reference}</span>: {u.reason}</li>)}</ul></div>
      )}
      <Table rows={list.data?.slice().reverse()} rowKey={(b) => b.id} empty={t('bo.noBatches')} columns={[
        { header: t('common.date'), render: (b) => <DateText iso={b.preparedAt} /> },
        { header: t('bo.items'), render: (b) => b.items.map((i) => `${label(`item_${i.kind}`)} ${i.beneficiary}`).join(' · ') },
        { header: t('bo.total'), align: 'end', render: (b) => <Money egp={b.total} /> },
        { header: t('bo.preparedBy'), render: (b) => b.preparedBy },
        { header: t('common.status'), render: (b) => <Badge code={b.status} /> },
        { header: t('bo.rejectedItems'), align: 'end', render: (b) => <MoneyP p={b.items.filter((i) => i.status === 'rejected').reduce((s, i) => s + i.amountPiastres, 0) || undefined} /> },
      ]} />
    </Page>
  );
}
