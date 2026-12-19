import { useState } from 'react';
import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { addDaysIso, Badge, Button, Card, DateText, ErrorBanner, Field, MoneyP, Notice, Page, Table, Tabs, todayIso, useAction } from '../shared/ui';
import { useStaff } from './BackofficeApp';

interface TbRow { account: string; analytic?: string; name?: string; nameAr?: string; balancePiastres: number }
interface Journal { id: string; ref: string; journalDate: string; totalPiastres: number; status: string; moveId?: string; error?: string; attempts: number }
interface Recon { id: string; asOf: string; status: string; unpostedJournals: number; createdAt: string;
  accounts: { account: string; name: string; subledger: number; gl: number; difference: number }[]; loanCore: { reference: string; difference: number }[] }

type Tab = 'tb' | 'journals' | 'recon';

export function AccountingPage() {
  const { t, lang } = useI18n();
  const { can } = useStaff();
  const api = useApi();
  const act = useAction();
  const [tab, setTab] = useState<Tab>('tb');
  const [asOf, setAsOf] = useState(todayIso());
  const tb = useLoad((a) => a.get<{ rows: TbRow[]; totals: { balanced: boolean } }>(`/accounting/trial-balance?asOf=${asOf}`), [asOf]);
  const journals = useLoad((a) => a.get<Journal[]>('/accounting/journals'));
  const recons = useLoad((a) => a.get<Recon[]>('/accounting/reconciliations'));
  const yesterday = addDaysIso(todayIso(), -1);
  return (
    <Page title={t('bo.accounting')} subtitle={t('bo.accountingHelp')} actions={can('accounting.manage') && (
      <>
        <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post('/accounting/journals', { date: yesterday }); await journals.reload(); }, t('bo.posted'))}>{t('bo.postYesterday')}</Button>
        <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post('/accounting/reconcile', { asOf: yesterday }); await recons.reload(); setTab('recon'); })}>{t('bo.reconcile')}</Button>
        <Button variant="ghost" busy={act.busy} onClick={() => act.run(() => api.post('/accounting/fee-invoices/run'), t('bo.feeInvoicesRun'))}>{t('bo.feeInvoices')}</Button>
      </>
    )}>
      <ErrorBanner error={act.error} />
      <Notice text={act.notice} />
      <Tabs<Tab> value={tab} onChange={setTab} tabs={[{ key: 'tb', label: t('bo.trialBalance') }, { key: 'journals', label: t('bo.journals') }, { key: 'recon', label: t('bo.reconciliations') }]} />
      {tab === 'tb' && (
        <Card actions={<Field label={t('bo.asOf')}>{(id) => <input id={id} type="date" value={asOf} max={todayIso()} onChange={(e) => setAsOf(e.target.value)} />}</Field>}>
          <ErrorBanner error={tb.error} />
          {tb.data && <Badge code={tb.data.totals.balanced ? 'balanced' : 'differences'} />}
          <Table rows={tb.data?.rows} rowKey={(r) => `${r.account}|${r.analytic ?? ''}`} columns={[
            { header: t('bo.account'), render: (r) => <span dir="ltr">{r.account}{r.analytic ? ` · ${r.analytic}` : ''}</span> },
            { header: t('bo.name'), render: (r) => (lang === 'ar' ? r.nameAr : r.name) },
            { header: t('bo.debit'), align: 'end', render: (r) => (r.balancePiastres > 0 ? <MoneyP p={r.balancePiastres} /> : '') },
            { header: t('bo.credit'), align: 'end', render: (r) => (r.balancePiastres < 0 ? <MoneyP p={-r.balancePiastres} /> : '') },
          ]} />
        </Card>
      )}
      {tab === 'journals' && (
        <Table rows={journals.data?.slice().reverse()} rowKey={(j) => j.id} empty={t('bo.noJournals')} columns={[
          { header: t('offer.reference'), render: (j) => <span dir="ltr">{j.ref}</span> },
          { header: t('common.date'), render: (j) => <DateText iso={j.journalDate} /> },
          { header: t('bo.total'), align: 'end', render: (j) => <MoneyP p={j.totalPiastres} /> },
          { header: t('common.status'), render: (j) => <><Badge code={j.status} />{j.error && <small className="muted"> {j.error}</small>}</> },
          { header: 'Odoo', render: (j) => <span dir="ltr">{j.moveId}</span> },
        ]} />
      )}
      {tab === 'recon' && recons.data?.map((r) => (
        <Card key={r.id} title={`${t('bo.asOf')} ${r.asOf}`} actions={<Badge code={r.status} />}>
          {r.unpostedJournals > 0 && <div className="banner warn">{t('bo.unposted', { n: r.unpostedJournals })}</div>}
          <Table rows={r.accounts} rowKey={(a) => a.account} columns={[
            { header: t('bo.account'), render: (a) => <span dir="ltr">{a.account}</span> },
            { header: t('bo.name'), render: (a) => a.name },
            { header: t('bo.subledger'), align: 'end', render: (a) => <MoneyP p={a.subledger} /> },
            { header: 'Odoo', align: 'end', render: (a) => <MoneyP p={a.gl} /> },
            { header: t('bo.difference'), align: 'end', render: (a) => (a.difference ? <strong className="bad"><MoneyP p={a.difference} /></strong> : '0') },
          ]} />
          {!!r.loanCore.length && <div className="banner bad">{t('bo.loanCoreDiff', { n: r.loanCore.length })}: {r.loanCore.map((l) => l.reference).join(', ')}</div>}
        </Card>
      ))}
    </Page>
  );
}
