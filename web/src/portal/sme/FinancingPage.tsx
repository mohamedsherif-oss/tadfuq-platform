import { useState } from 'react';
import { useLoad } from '../../shared/api';
import { useI18n } from '../../shared/i18n';
import { Badge, Card, DateText, ErrorBanner, Loading, Modal, Money, MoneyP, Page, Table } from '../../shared/ui';
import { useSme } from '../PortalApp';

interface Position { advance: number; principalOutstanding: number; lateInterestOutstanding: number; totalDue: number; repaid: number; rebateDue: number; rebatesPaid: number;
  ledger?: { id: string; kind: string; amountPiastres: number; valueDate: string; ref?: string }[] }
interface Advance { id: string; reference: string; status: string; collectionRoute: string; advance: number; payout: number; dueDate?: string; position: Position }

export function FinancingPage() {
  const { smeId } = useSme();
  const { t, label } = useI18n();
  const [open, setOpen] = useState<string>();
  const list = useLoad((api) => api.get<Advance[]>(`/smes/${smeId}/advances`), [smeId]);
  return (
    <Page title={t('fin.title')} subtitle={t('fin.subtitle')}>
      <ErrorBanner error={list.error} />
      <Table rows={list.data?.slice().reverse()} rowKey={(a) => a.id} empty={t('fin.none')} columns={[
        { header: t('offer.reference'), render: (a) => <button className="link" onClick={() => setOpen(a.id)} dir="ltr">{a.reference}</button> },
        { header: t('inv.route'), render: (a) => label(`route_${a.collectionRoute}`) },
        { header: t('offer.advance'), align: 'end', render: (a) => <Money egp={a.advance} /> },
        { header: t('fin.due'), render: (a) => <DateText iso={a.dueDate} /> },
        { header: t('fin.owed'), align: 'end', render: (a) => <Money egp={a.position.totalDue} /> },
        { header: t('common.status'), render: (a) => <Badge code={a.status} /> },
      ]} />
      <Modal open={!!open} title={t('fin.detail')} onClose={() => setOpen(undefined)}>{open && <AdvanceDetail id={open} />}</Modal>
    </Page>
  );
}

function AdvanceDetail({ id }: { id: string }) {
  const { t, label } = useI18n();
  const d = useLoad((api) => api.get<Advance>(`/factoring/${id}`), [id]);
  if (d.error) return <ErrorBanner error={d.error} />;
  if (!d.data) return <Loading />;
  const a = d.data; const p = a.position;
  return (
    <>
      <dl className="terms">
        <dt>{t('offer.reference')}</dt><dd dir="ltr">{a.reference}</dd>
        <dt>{t('offer.advance')}</dt><dd><Money egp={p.advance} /></dd>
        <dt>{t('fin.repaid')}</dt><dd><Money egp={p.repaid} /></dd>
        <dt>{t('fin.principalLeft')}</dt><dd><Money egp={p.principalOutstanding} /></dd>
        <dt>{t('fin.lateInterest')}</dt><dd><Money egp={p.lateInterestOutstanding} /></dd>
        <dt><strong>{t('fin.owed')}</strong></dt><dd><strong><Money egp={p.totalDue} /></strong></dd>
        {p.rebateDue > 0 && <><dt>{t('fin.rebateDue')}</dt><dd><Money egp={p.rebateDue} /></dd></>}
      </dl>
      {a.collectionRoute === 'undisclosed' && p.totalDue > 0 && <div className="banner info">{t('fin.howToRepay', { ref: a.reference })}</div>}
      <Card title={t('fin.statement')}>
        <Table rows={p.ledger} rowKey={(e) => e.id} columns={[
          { header: t('common.date'), render: (e) => <DateText iso={e.valueDate} /> },
          { header: t('fin.entry'), render: (e) => label(`ledger_${e.kind}`) },
          { header: t('inv.amount'), align: 'end', render: (e) => <MoneyP p={e.amountPiastres} /> },
        ]} />
      </Card>
    </>
  );
}
