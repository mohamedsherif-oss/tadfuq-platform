import { useState } from 'react';
import { useApi, useLoad } from '../../shared/api';
import { useI18n } from '../../shared/i18n';
import { Badge, Button, Card, DateText, ErrorBanner, Field, Modal, Money, Notice, Page, SigningCode, Table, Tabs, todayIso, useAction } from '../../shared/ui';
import { useSme } from '../PortalApp';

interface Mandate { id: string; status: string; account: string; dailyLimit: number; signedAt?: string }
interface Supplier { id: string; legalName?: string; taxRegistrationNo?: string; account: string; accountName: string; verification: string; screening: string; status: string; payable: boolean;
  pendingChange?: { account: string; requestedBy: string; verification: string } }
interface Payable { invoiceId: string; etaUuid: string; internalId?: string; supplierName?: string; supplierId?: string; supplierPayable: boolean; dueDate: string; net: number; scheduled: number; open: number; overdue: boolean }
interface Payment { id: string; reference?: string; supplierName?: string; amount: number; scheduledFor: string; status: string; approvalsRequired: number; approvals: { approverId: string }[]; createdBy?: string; failureReason?: string }

type TabKey = 'payables' | 'payments' | 'suppliers' | 'mandate';

export function PaymentsPage() {
  const { smeId, can } = useSme();
  const { t } = useI18n();
  const [tab, setTab] = useState<TabKey>('payables');
  const [paying, setPaying] = useState<Partial<Payable> & { supplierId?: string }>();
  const mandate = useLoad((api) => api.get<{ mandate: Mandate | null }>(`/smes/${smeId}/payment-mandate`), [smeId]);
  return (
    <Page title={t('pay.title')} subtitle={t('pay.subtitle')}>
      {mandate.data && !mandate.data.mandate && <div className="banner warn">{t('pay.needMandate')} <button className="link" onClick={() => setTab('mandate')}>{t('pay.setUpMandate')}</button></div>}
      <Tabs<TabKey> value={tab} onChange={setTab} tabs={[
        { key: 'payables', label: t('pay.payables') }, { key: 'payments', label: t('pay.payments') },
        { key: 'suppliers', label: t('pay.suppliers') }, { key: 'mandate', label: t('pay.mandate') },
      ]} />
      {tab === 'payables' && <Payables onPay={(p) => setPaying(p)} canCreate={can('supplier_payments.create')} />}
      {tab === 'payments' && <Payments />}
      {tab === 'suppliers' && <Suppliers onPay={(s) => setPaying({ supplierId: s.id, supplierName: s.legalName })} />}
      {tab === 'mandate' && <MandateTab current={mandate.data?.mandate ?? undefined} reload={() => void mandate.reload()} />}
      <Modal open={!!paying} title={t('pay.new')} onClose={() => setPaying(undefined)}>
        {paying && <NewPayment initial={paying} onDone={() => { setPaying(undefined); setTab('payments'); }} />}
      </Modal>
    </Page>
  );
}

function Payables({ onPay, canCreate }: { onPay: (p: Payable) => void; canCreate: boolean }) {
  const { smeId } = useSme();
  const { t } = useI18n();
  const list = useLoad((api) => api.get<Payable[]>(`/smes/${smeId}/payables`), [smeId]);
  return (
    <>
      <ErrorBanner error={list.error} />
      <Table rows={list.data} rowKey={(p) => p.invoiceId} empty={t('pay.noPayables')} columns={[
        { header: t('inv.supplier'), render: (p) => p.supplierName },
        { header: t('inv.number'), render: (p) => <span dir="ltr">{p.internalId ?? p.etaUuid.slice(0, 12)}</span> },
        { header: t('inv.due'), render: (p) => <>{<DateText iso={p.dueDate} />} {p.overdue && <Badge code="overdue" />}</> },
        { header: t('pay.net'), align: 'end', render: (p) => <Money egp={p.net} /> },
        { header: t('pay.scheduled'), align: 'end', render: (p) => <Money egp={p.scheduled} /> },
        { header: t('pay.left'), align: 'end', render: (p) => <Money egp={p.open} /> },
        { header: '', render: (p) => canCreate && p.open > 0 && (p.supplierPayable
          ? <Button variant="secondary" onClick={() => onPay(p)}>{t('pay.pay')}</Button>
          : <small className="muted">{p.supplierId ? t('pay.supplierNotReady') : t('pay.addSupplierFirst')}</small>) },
      ]} />
    </>
  );
}

function NewPayment({ initial, onDone }: { initial: Partial<Payable> & { supplierId?: string }; onDone: () => void }) {
  const { smeId } = useSme();
  const { t } = useI18n();
  const api = useApi();
  const act = useAction();
  const [amount, setAmount] = useState(String(initial.open ?? ''));
  const [date, setDate] = useState(todayIso());
  return (
    <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
      await api.post(`/smes/${smeId}/supplier-payments`, { supplierId: initial.supplierId, amount: Number(amount), scheduledFor: date, mode: 'own_funds', etaInvoiceUuid: initial.etaUuid }, true);
      onDone();
    }); }}>
      <p><strong>{initial.supplierName}</strong>{initial.internalId && <span dir="ltr"> · {initial.internalId}</span>}</p>
      <Field label={t('pay.amount')}>{(id) => <input id={id} type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required dir="ltr" />}</Field>
      <Field label={t('pay.date')} hint={t('pay.dateHint')}>{(id) => <input id={id} type="date" min={todayIso()} value={date} onChange={(e) => setDate(e.target.value)} required />}</Field>
      <p className="muted small">{t('pay.approvalRule')}</p>
      <ErrorBanner error={act.error} />
      <Button type="submit" busy={act.busy}>{t('pay.create')}</Button>
    </form>
  );
}

function Payments() {
  const { smeId, can } = useSme();
  const { t } = useI18n();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<Payment[]>(`/smes/${smeId}/supplier-payments`), [smeId]);
  return (
    <>
      <ErrorBanner error={list.error ?? act.error} />
      <Notice text={act.notice} />
      <Table rows={list.data} rowKey={(p) => p.id} empty={t('pay.noPayments')} columns={[
        { header: t('offer.reference'), render: (p) => <span dir="ltr">{p.reference}</span> },
        { header: t('inv.supplier'), render: (p) => p.supplierName },
        { header: t('pay.date'), render: (p) => <DateText iso={p.scheduledFor} /> },
        { header: t('pay.amount'), align: 'end', render: (p) => <Money egp={p.amount} /> },
        { header: t('pay.approvals'), render: (p) => `${p.approvals.length}/${p.approvalsRequired}` },
        { header: t('common.status'), render: (p) => <><Badge code={p.status} />{p.failureReason && <small className="muted"> {p.failureReason}</small>}</> },
        { header: '', render: (p) => p.status === 'pending_approval' || p.status === 'approved' ? (
          <span className="actions">
            {p.status === 'pending_approval' && can('supplier_payments.approve') && (
              <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post(`/supplier-payments/${p.id}/approve`, {}, true); await list.reload(); }, t('pay.approved'))}>{t('common.approve')}</Button>
            )}
            {can('supplier_payments.create') && (
              <Button variant="ghost" busy={act.busy} onClick={() => act.run(async () => { await api.post(`/smes/${smeId}/supplier-payments/${p.id}/cancel`, { reason: 'Cancelled in the portal' }); await list.reload(); })}>{t('common.cancel')}</Button>
            )}
          </span>
        ) : null },
      ]} />
    </>
  );
}

function Suppliers({ onPay }: { onPay: (s: Supplier) => void }) {
  const { smeId, can } = useSme();
  const { t } = useI18n();
  const api = useApi();
  const act = useAction();
  const list = useLoad((a) => a.get<Supplier[]>(`/smes/${smeId}/suppliers`), [smeId]);
  const [form, setForm] = useState({ taxRegistrationNo: '', legalName: '', iban: '', accountName: '' });
  const [change, setChange] = useState<Supplier>();
  const [newAcct, setNewAcct] = useState({ iban: '', accountName: '' });
  return (
    <>
      <ErrorBanner error={list.error ?? act.error} />
      <Notice text={act.notice} />
      <Table rows={list.data} rowKey={(s) => s.id} empty={t('pay.noSuppliers')} columns={[
        { header: t('pay.supplierName'), render: (s) => s.legalName },
        { header: t('pay.account'), render: (s) => <span dir="ltr">{s.account}</span> },
        { header: t('common.status'), render: (s) => <><Badge code={s.status} /> {s.verification !== 'verified' && <Badge code={s.verification} />}</> },
        { header: '', render: (s) => (
          <span className="actions">
            {s.payable && can('supplier_payments.create') && <Button variant="secondary" onClick={() => onPay(s)}>{t('pay.pay')}</Button>}
            {s.pendingChange ? (can('suppliers.manage') && (
              <>
                <small>{t('pay.changeWaiting', { account: s.pendingChange.account })}</small>
                <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post(`/smes/${smeId}/suppliers/${s.id}/account/decide`, { approve: true }); await list.reload(); }, t('pay.changeConfirmed'))}>{t('common.confirm')}</Button>
                <Button variant="ghost" busy={act.busy} onClick={() => act.run(async () => { await api.post(`/smes/${smeId}/suppliers/${s.id}/account/decide`, { approve: false }); await list.reload(); })}>{t('common.reject')}</Button>
              </>
            )) : can('suppliers.manage') && <Button variant="ghost" onClick={() => setChange(s)}>{t('pay.changeAccount')}</Button>}
          </span>
        ) },
      ]} />
      {can('suppliers.manage') && (
        <Card title={t('pay.addSupplier')}>
          <form className="grid2" onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
            await api.post(`/smes/${smeId}/suppliers`, form); setForm({ taxRegistrationNo: '', legalName: '', iban: '', accountName: '' }); await list.reload();
          }, t('pay.supplierAdded')); }}>
            <Field label={t('pay.taxNo')}>{(id) => <input id={id} value={form.taxRegistrationNo} onChange={(e) => setForm({ ...form, taxRegistrationNo: e.target.value })} pattern="\d{9}" required dir="ltr" />}</Field>
            <Field label={t('pay.supplierName')}>{(id) => <input id={id} value={form.legalName} onChange={(e) => setForm({ ...form, legalName: e.target.value })} required />}</Field>
            <Field label={t('pay.iban')}>{(id) => <input id={id} value={form.iban} onChange={(e) => setForm({ ...form, iban: e.target.value })} placeholder="EG.." required dir="ltr" />}</Field>
            <Field label={t('pay.accountName')}>{(id) => <input id={id} value={form.accountName} onChange={(e) => setForm({ ...form, accountName: e.target.value })} required />}</Field>
            <div><Button type="submit" busy={act.busy}>{t('pay.addSupplier')}</Button><p className="muted small">{t('pay.addHelp')}</p></div>
          </form>
        </Card>
      )}
      <Modal open={!!change} title={t('pay.changeAccount')} onClose={() => setChange(undefined)}>
        <p className="muted">{t('pay.changeHelp')}</p>
        <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
          await api.put(`/smes/${smeId}/suppliers/${change!.id}/account`, newAcct); setChange(undefined); await list.reload();
        }, t('pay.changeRequested')); }}>
          <Field label={t('pay.iban')}>{(id) => <input id={id} value={newAcct.iban} onChange={(e) => setNewAcct({ ...newAcct, iban: e.target.value })} required dir="ltr" />}</Field>
          <Field label={t('pay.accountName')}>{(id) => <input id={id} value={newAcct.accountName} onChange={(e) => setNewAcct({ ...newAcct, accountName: e.target.value })} required />}</Field>
          <Button type="submit" busy={act.busy}>{t('common.submit')}</Button>
        </form>
      </Modal>
    </>
  );
}

function MandateTab({ current, reload }: { current?: Mandate; reload: () => void }) {
  const { smeId, can } = useSme();
  const { t } = useI18n();
  const api = useApi();
  const act = useAction();
  const [limit, setLimit] = useState('500000');
  const [started, setStarted] = useState<{ mandateId: string; text: { account: string; terms: string[]; termsAr: string[] } }>();
  const { lang } = useI18n();
  return (
    <Card title={t('pay.mandate')}>
      <p className="muted">{t('pay.mandateExplain')}</p>
      <ErrorBanner error={act.error} />
      <Notice text={act.notice} />
      {current && (
        <dl className="terms">
          <dt>{t('common.status')}</dt><dd><Badge code={current.status} /></dd>
          <dt>{t('pay.account')}</dt><dd dir="ltr">{current.account}</dd>
          <dt>{t('pay.dailyLimit')}</dt><dd><Money egp={current.dailyLimit} /></dd>
          <dt>{t('pay.signedAt')}</dt><dd><DateText iso={current.signedAt} /></dd>
        </dl>
      )}
      {can('payments.mandate') && !started && (
        <form className="row" onSubmit={(e) => { e.preventDefault(); void act.run(async () => setStarted(await api.post(`/smes/${smeId}/payment-mandate/start`, { dailyLimit: Number(limit) }))); }}>
          <Field label={t('pay.dailyLimit')}>{(id) => <input id={id} type="number" min="1" value={limit} onChange={(e) => setLimit(e.target.value)} dir="ltr" />}</Field>
          <Button type="submit" busy={act.busy}>{current ? t('pay.changeLimit') : t('pay.signMandate')}</Button>
          {current && <Button variant="danger" busy={act.busy} onClick={() => act.run(async () => { await api.post(`/smes/${smeId}/payment-mandate/revoke`); reload(); }, t('pay.revoked'))}>{t('pay.revoke')}</Button>}
        </form>
      )}
      {started && (
        <>
          <ol className="terms-list">{(lang === 'ar' ? started.text.termsAr : started.text.terms).map((x, i) => <li key={i}>{x}</li>)}</ol>
          <SigningCode busy={act.busy} onSubmit={(code) => act.run(async () => {
            await api.post(`/smes/${smeId}/payment-mandate/sign`, { mandateId: started.mandateId, code }); setStarted(undefined); reload();
          }, t('pay.mandateActive'))} />
        </>
      )}
    </Card>
  );
}
