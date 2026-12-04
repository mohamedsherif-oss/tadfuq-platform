import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, type Supplier, type SupplierPayment } from '../../api';
import { useI18n, ltr } from '../../i18n';
import { addDays, formatIban, isValidIban, makeIban, todayIso } from '../../lib';
import { loadCash, saveCash, useSession, type CashSettings } from '../../session';
import { ForecastChart } from '../../components/ForecastChart';
import { Field, Loading, Modal, useErrorText, useLoad, useToast } from '../../components/ui';
import { PageTop } from './Layout';

// --- Cash flow (Tadfuq forecast) ----------------------------------------------------------
export function CashFlow() {
  const { t, money, date, num } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const smeId = s.me!.sme!.id;
  const defaults: CashSettings = { minBuffer: 50_000, recurring: [{ name: t('defaultSalaries'), amount: 180_000, day_of_month: 25 }] };
  const [cash, setCash] = useState<CashSettings>(() => loadCash(smeId, defaults));
  const [editing, setEditing] = useState(false);
  const f = useLoad(async () => {
    const [forecast, invoices] = await Promise.all([api.forecast({ minBuffer: cash.minBuffer, recurringOutflows: cash.recurring }).catch((e) => e as Error), api.invoices()]);
    return { forecast, invoices };
  }, [cash]);
  if (f.loading && !f.data) return <Loading />;
  const fc = f.data && !(f.data.forecast instanceof Error) ? f.data.forecast : undefined;
  const invoices = f.data?.invoices ?? [];
  const today = todayIso();
  const open = invoices.filter((i) => i.direction === 'receivable' && i.docType === 'I' && !i.paidAt);
  const owed = open.reduce((a, i) => a + i.net, 0);
  const overdue = open.filter((i) => i.dueDate < today).reduce((a, i) => a + i.net, 0);
  const low = fc ? Math.min(...fc.daily.map((x) => x.p50)) : undefined;
  const gap = fc?.gaps[0];
  const cand = gap && fc?.financing_candidates.find((c) => c.covers_gap_starting === gap.start);
  const candInv = cand && invoices.find((i) => i.id === cand.receivable_id);
  const nameOf = (tax: string) => invoices.find((i) => i.counterpartyTaxNo === tax)?.counterparty ?? tax;

  return (
    <>
      <PageTop title={t('cfTitle')} sub={t('cfSub')}><button className="btn ghost" onClick={() => setEditing(true)}>{t('cfSettings')}</button></PageTop>
      <div className="kpis">
        <div className="kpi"><span>{t('kpiCash')}</span><b className="num">{money(fc?.openingBalance ?? 0)}</b></div>
        <div className="kpi"><span>{t('kpiReceivable')}</span><b className="num">{money(owed)}</b></div>
        <div className="kpi"><span>{t('kpiOverdue')}</span><b className={`num${overdue ? ' bad' : ''}`}>{money(overdue)}</b></div>
        <div className="kpi"><span>{t('kpiLow')}</span><b className={`num ${low !== undefined && low < cash.minBuffer ? 'bad' : 'good'}`}>{low !== undefined ? money(low) : '–'}</b></div>
      </div>
      <div className="grid2">
        <div className="card">
          {fc ? <>
            <ForecastChart data={fc} buffer={cash.minBuffer} />
            <div className="legend">
              <span><i style={{ background: '#1F5FA8', height: 3 }} />{t('legendLikely')}</span><span><i style={{ background: '#d6e4f5' }} />{t('legendRange')}</span>
              <span><i style={{ background: 'repeating-linear-gradient(90deg,#c8362b 0 6px,transparent 6px 10px)', height: 2 }} />{t('legendBuffer')}</span><span><i style={{ background: '#fdecea' }} />{t('legendGap')}</span>
            </div>
          </> : <div className="alertbox">{t('forecastError')}</div>}
        </div>
        <div className="stack">
          {gap ? (
            <div className="alert">
              <h3>{t('gapTitle', { date: date(gap.start) })}</h3>
              <p>{t('gapText', { amount: money(gap.shortfall), buffer: money(cash.minBuffer) })}</p>
              {candInv && candInv.eligible && <><p><b>{t('gapFix', { invoice: ltr(candInv.internalId ?? ''), buyer: candInv.counterparty ?? '' })}</b></p>
                <button className="btn" onClick={() => nav('/app/finance', { state: { invoiceIds: [candInv.id] } })}>{t('gapCta')}</button></>}
            </div>
          ) : fc && <div className="alert ok"><h3>{t('noGapTitle')}</h3><p>{t('noGapText')}</p></div>}
          {fc && fc.buyer_delays.length > 0 && (
            <div className="card stack">
              <h3>{t('buyersTitle')}</h3>
              {fc.buyer_delays.filter((b) => b.counterparty !== 'TADFUQ').map((b) => (
                <div key={b.counterparty} className="line">
                  <span className="who"><b>{nameOf(b.counterparty)}</b><small>{t('buyerSamples', { n: num(b.samples) })}</small></span>
                  <span className={`pill ${b.median_days_late <= 5 ? 'p-green' : b.median_days_late <= 30 ? 'p-amber' : 'p-red'}`}>{b.median_days_late <= 0 ? t('buyerOnTime') : t('buyerLate', { d: num(b.median_days_late) })}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {editing && <CashSettingsForm value={cash} onClose={() => setEditing(false)} onSave={(v) => { saveCash(smeId, v); setCash(v); setEditing(false); toast(t('saved')); }} />}
    </>
  );
}

function CashSettingsForm({ value, onClose, onSave }: { value: CashSettings; onClose: () => void; onSave: (v: CashSettings) => void }) {
  const { t } = useI18n();
  const [c, setC] = useState(value);
  const setRec = (i: number, k: 'name' | 'amount' | 'day_of_month', v: string) =>
    setC({ ...c, recurring: c.recurring.map((r, j) => (j === i ? { ...r, [k]: k === 'name' ? v : k === 'day_of_month' ? Math.min(28, Math.max(1, Number(v.replace(/\D/g, '')) || 1)) : Number(v.replace(/\D/g, '')) } : r)) });
  return (
    <Modal title={t('cfSettings')} onClose={onClose}>
      <Field label={t('minBuffer')}><input className="ltr num" inputMode="numeric" value={c.minBuffer} onChange={(e) => setC({ ...c, minBuffer: Number(e.target.value.replace(/\D/g, '')) })} /></Field>
      <b className="small">{t('recurring')}</b>
      {c.recurring.map((r, i) => (
        <div key={i} className="row" style={{ alignItems: 'flex-end' }}>
          <div className="grow"><Field label={t('recName')}><input value={r.name} onChange={(e) => setRec(i, 'name', e.target.value)} /></Field></div>
          <div style={{ width: 130 }}><Field label={t('recAmount')}><input className="ltr num" value={r.amount} onChange={(e) => setRec(i, 'amount', e.target.value)} /></Field></div>
          <div style={{ width: 90 }}><Field label={t('recDay')}><input className="ltr num" value={r.day_of_month} onChange={(e) => setRec(i, 'day_of_month', e.target.value)} /></Field></div>
          <button className="btn light sm" aria-label={t('remove')} onClick={() => setC({ ...c, recurring: c.recurring.filter((_, j) => j !== i) })}>×</button>
        </div>
      ))}
      <button className="btn link small" style={{ alignSelf: 'flex-start' }} onClick={() => setC({ ...c, recurring: [...c.recurring, { name: t('defaultRent'), amount: 25_000, day_of_month: 1 }] })}>+ {t('recAdd')}</button>
      <button className="btn" onClick={() => onSave({ ...c, recurring: c.recurring.filter((r) => r.name && r.amount > 0) })}>{t('save')}</button>
    </Modal>
  );
}

// --- Suppliers ----------------------------------------------------------------------------
const payPill: Record<SupplierPayment['status'], string> = { pending_approval: 'p-amber', approved: 'p-blue', submitted: 'p-blue', paid: 'p-green', failed: 'p-red', cancelled: 'p-grey' };

export function Suppliers() {
  const { t, tk, money, date } = useI18n();
  const toast = useToast();
  const errText = useErrorText();
  const [params] = useSearchParams();
  const d = useLoad(async () => {
    const [suppliers, payments, invoices] = await Promise.all([api.suppliers(), api.payments(), api.invoices()]);
    return { suppliers, payments, invoices: invoices.filter((i) => i.direction === 'payable' && !i.paidAt && i.docType === 'I') };
  }, []);
  const [adding, setAdding] = useState(false);
  const [paying, setPaying] = useState<boolean>(!!params.get('invoice'));
  if (d.loading && !d.data) return <Loading />;
  if (!d.data) return <div className="alertbox">{errText(d.error)}</div>;
  const { suppliers, payments, invoices } = d.data;
  const approve = async (p: SupplierPayment, as?: string) => { try { await api.approvePayment(p.id, as); await d.reload(); } catch (e) { toast(errText(e)); } };
  return (
    <>
      <PageTop title={t('pSuppliers')} sub={t('supSub')}>
        <button className="btn ghost" onClick={() => setAdding(true)}>{t('supAdd')}</button>
        <button className="btn" onClick={() => (suppliers.length ? setPaying(true) : setAdding(true))}>{t('payNew')}</button>
      </PageTop>
      <div className="grid2" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)' }}>
        <div className="card stack">
          <h3>{t('supList')}</h3>
          {suppliers.length === 0 ? <div className="empty">{t('supEmpty')}</div> : suppliers.map((x) => (
            <div key={x.id} className="line"><span className="who"><b>{x.legalName}</b><small className="num" dir="ltr" style={{ display: 'inline-block' }}>{formatIban(x.iban)}</small></span>
              <span className={`pill ${x.screening === 'hit' ? 'p-red' : x.verification === 'verified' ? 'p-green' : 'p-amber'}`}>{x.screening === 'hit' ? t('supScreenHit') : x.verification === 'verified' ? t('supVerified') : t('supFailed')}</span></div>
          ))}
        </div>
        <div className="card stack">
          <h3>{t('payments')}</h3>
          {payments.length === 0 ? <div className="empty">{t('payEmpty')}</div> : payments.map((p) => {
            const mine = p.approvals.some((a) => a.approverId.startsWith('user:'));
            return (
              <div key={p.id} className="panel stack" style={{ gap: 8 }}>
                <div className="row between"><b>{suppliers.find((x) => x.id === p.supplierId)?.legalName}</b><b className="num">{money(p.amount)}</b></div>
                <div className="row between small"><span className="soft">{date(p.scheduledFor)} · {t(p.mode === 'own_funds' ? 'payOwn' : 'payFinance')}</span>
                  <span className={`pill ${payPill[p.status]}`}>{tk(`ps_${p.status}`)}{p.status === 'pending_approval' ? ` (${p.approvals.length}/${p.approvalsRequired})` : ''}</span></div>
                {p.status === 'pending_approval' && (
                  <div className="row">
                    {!mine && <button className="btn sm" onClick={() => approve(p)}>{t('approve')}</button>}
                    {mine && p.approvalsRequired > p.approvals.length && <button className="btn sm ghost" onClick={() => approve(p, 'finance-manager')}>{t('approveAs', { who: t('secondApprover') })}</button>}
                    {p.approvalsRequired > 1 && <span className="small soft">{t('needTwo')}</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {adding && <AddSupplier onClose={() => setAdding(false)} onDone={async () => { setAdding(false); await d.reload(); }} />}
      {paying && suppliers.length > 0 && <NewPayment suppliers={suppliers} invoices={invoices} preInvoice={params.get('invoice') ?? undefined} preAmount={params.get('amount') ?? undefined}
        onClose={() => setPaying(false)} onDone={async () => { setPaying(false); await d.reload(); }} />}
    </>
  );
}

function AddSupplier({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const errText = useErrorText();
  const [f, setF] = useState({ legalName: '', taxRegistrationNo: '', iban: '', accountName: '' });
  const [err, setErr] = useState<string>();
  const ok = f.legalName.length > 1 && /^\d{9}$/.test(f.taxRegistrationNo) && isValidIban(f.iban) && f.accountName.length > 2;
  const submit = async (e: FormEvent) => { e.preventDefault(); try { await api.addSupplier({ ...f, iban: f.iban.replace(/\s+/g, '').toUpperCase() }); onDone(); } catch (x) { setErr(errText(x)); } };
  return (
    <Modal title={t('supAdd')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field label={t('supName')}><input value={f.legalName} onChange={(e) => setF({ ...f, legalName: e.target.value })} /></Field>
        <div className="grid2f">
          <Field label={t('supTax')} hint={t('taxNoHint')}><input className="ltr num" value={f.taxRegistrationNo} onChange={(e) => setF({ ...f, taxRegistrationNo: e.target.value.replace(/\D/g, '').slice(0, 9) })} /></Field>
          <Field label={t('supAccName')}><input value={f.accountName} onChange={(e) => setF({ ...f, accountName: e.target.value })} /></Field>
        </div>
        <Field label={t('supIban')} hint={t('ibanHint')}><input className="ltr num" value={f.iban} onChange={(e) => setF({ ...f, iban: e.target.value })} /></Field>
        <button type="button" className="btn link small" style={{ alignSelf: 'flex-start' }} onClick={() => setF({ legalName: 'Packaging Supplies (demo)', taxRegistrationNo: '400000001', iban: formatIban(makeIban('0003000100000000774410001')), accountName: 'Packaging Supplies' })}>{t('ibanSample')}</button>
        {err && <div className="alertbox">{err}</div>}
        <button className="btn" disabled={!ok}>{t('save')}</button>
      </form>
    </Modal>
  );
}

function NewPayment({ suppliers, invoices, preInvoice, preAmount, onClose, onDone }: { suppliers: Supplier[]; invoices: { etaUuid: string; internalId?: string; net: number; counterparty?: string }[]; preInvoice?: string; preAmount?: string; onClose: () => void; onDone: () => void }) {
  const { t, money } = useI18n();
  const errText = useErrorText();
  const today = todayIso();
  const pre = invoices.find((i) => i.etaUuid === preInvoice);
  const [f, setF] = useState({ supplierId: (pre && suppliers.find((x) => x.legalName === pre.counterparty)?.id) ?? suppliers[0].id, amount: preAmount ?? '', scheduledFor: today, etaInvoiceUuid: pre?.etaUuid ?? '', mode: 'own_funds', repaymentDate: addDays(today, 60) });
  const [err, setErr] = useState<string>();
  const amount = Number(f.amount);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { await api.createPayment({ supplierId: f.supplierId, amount, scheduledFor: f.scheduledFor, mode: f.mode, etaInvoiceUuid: f.etaInvoiceUuid || undefined, repaymentDate: f.mode === 'supplier_finance' ? f.repaymentDate : undefined }); onDone(); } catch (x) { setErr(errText(x)); }
  };
  return (
    <Modal title={t('payNew')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field label={t('payTo')}><select value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value })}>{suppliers.map((x) => <option key={x.id} value={x.id}>{x.legalName}</option>)}</select></Field>
        <Field label={t('payInvoice')}><select value={f.etaInvoiceUuid} onChange={(e) => { const i = invoices.find((x) => x.etaUuid === e.target.value); setF({ ...f, etaInvoiceUuid: e.target.value, amount: i ? String(i.net) : f.amount }); }}>
          <option value="">{t('payNone')}</option>{invoices.map((i) => <option key={i.etaUuid} value={i.etaUuid}>{i.internalId} · {money(i.net)}</option>)}</select></Field>
        <div className="grid2f">
          <Field label={t('payAmount')}><input className="ltr num" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value.replace(/[^\d.]/g, '') })} /></Field>
          <Field label={t('payDate')}><input className="ltr" type="date" min={today} value={f.scheduledFor} onChange={(e) => setF({ ...f, scheduledFor: e.target.value })} /></Field>
        </div>
        <Field label={t('payMode')}>
          <div className="stack" style={{ gap: 8 }}>
            {(['own_funds', 'supplier_finance'] as const).map((m) => (
              <label key={m} className={`radio-card${f.mode === m ? ' on' : ''}`}><input type="radio" name="mode" checked={f.mode === m} onChange={() => setF({ ...f, mode: m })} />
                <span className="stack" style={{ gap: 2 }}><b>{t(m === 'own_funds' ? 'payOwn' : 'payFinance')}</b><span className="small soft">{t(m === 'own_funds' ? 'payOwnText' : 'payFinanceText')}</span></span></label>
            ))}
          </div>
        </Field>
        {f.mode === 'supplier_finance' && <Field label={t('repayOn')}><input className="ltr" type="date" min={addDays(today, 7)} max={addDays(today, 180)} value={f.repaymentDate} onChange={(e) => setF({ ...f, repaymentDate: e.target.value })} /></Field>}
        {amount >= 100_000 && <div className="alertbox info small">{t('needTwo')}</div>}
        {err && <div className="alertbox">{err}</div>}
        <button className="btn" disabled={!(amount > 0) || (f.mode === 'supplier_finance' && !f.etaInvoiceUuid)}>{t('paySubmit')}</button>
      </form>
    </Modal>
  );
}
