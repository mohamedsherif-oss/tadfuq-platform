import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, type Supplier, type SupplierPayment } from '../../api';
import { useI18n, type TKey } from '../../i18n';
import { addDays, formatIban, isValidIban, makeIban, todayIso } from '../../lib';
import { useSession } from '../../session';
import { Field, Loading, useErrorText, useToast } from '../../components/ui';
import { PageTop, useLoad } from './Layout';

const payPill: Record<SupplierPayment['status'], string> = {
  pending_approval: 'p-amber', approved: 'p-blue', submitted: 'p-blue', paid: 'p-green', failed: 'p-red', cancelled: 'p-grey',
};

export function Suppliers() {
  const { t, money, date } = useI18n();
  const s = useSession();
  const toast = useToast();
  const errText = useErrorText();
  const [params] = useSearchParams();
  const sme = s.sme!;
  const data = useLoad(async () => {
    const [suppliers, payments, invoices] = await Promise.all([api.suppliers(sme.id), api.payments(sme.id), api.invoices(sme.id, 'payable')]);
    return { suppliers, payments, invoices };
  }, [sme.id]);
  const [adding, setAdding] = useState(false);
  const [paying, setPaying] = useState<boolean>(!!params.get('invoice'));

  if (data.loading && !data.data) return <Loading />;
  if (!data.data) return <div className="alertbox">{errText(data.error)}</div>;
  const { suppliers, payments, invoices } = data.data;
  const supName = (id: string) => suppliers.find((x) => x.id === id)?.legalName;

  const approve = async (p: SupplierPayment, as?: string) => {
    try { await api.approve(p.id, as); await data.reload(); } catch (e) { toast(errText(e)); }
  };

  return (
    <>
      <PageTop title={t('supTitle')} sub={t('supSub')}>
        <button className="btn ghost" onClick={() => setAdding(true)}>{t('supAdd')}</button>
        <button className="btn" disabled={!suppliers.length} onClick={() => setPaying(true)}>{t('payNew')}</button>
      </PageTop>

      <div className="grid2" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)' }}>
        <div className="card stack">
          <h3>{t('supList')}</h3>
          {suppliers.length === 0 ? <div className="empty">{t('supEmpty')}</div> : suppliers.map((x) => (
            <div key={x.id} className="line">
              <span className="who"><b>{x.legalName}</b><small className="num" style={{ direction: 'ltr', display: 'inline-block' }}>{formatIban(x.iban)}</small></span>
              <span className={`pill ${x.screening === 'hit' ? 'p-red' : x.verification === 'verified' ? 'p-green' : 'p-amber'}`}>
                {x.screening === 'hit' ? t('supScreenHit') : x.verification === 'verified' ? t('supVerified') : t('supFailed')}
              </span>
            </div>
          ))}
        </div>
        <div className="card stack">
          <h3>{t('payments')}</h3>
          {payments.length === 0 ? <div className="empty">{t('payEmpty')}</div> : payments.map((p) => {
            const mine = p.approvals.some((a) => a.approverId.startsWith('user:') || a.approverId.startsWith('portal:'));
            return (
              <div key={p.id} className="panel stack" style={{ gap: 8 }}>
                <div className="row between">
                  <b>{supName(p.supplierId)}</b>
                  <b className="num">{money(p.amount)}</b>
                </div>
                <div className="row between small">
                  <span className="soft">{date(p.scheduledFor)} · {t(p.mode === 'own_funds' ? 'payOwn' : 'payFinance')}</span>
                  <span className={`pill ${payPill[p.status]}`}>{t(`pstatus_${p.status}` as TKey)}{p.status === 'pending_approval' ? ` (${p.approvals.length}/${p.approvalsRequired})` : ''}</span>
                </div>
                {p.status === 'pending_approval' && (
                  <div className="row">
                    {!mine && <button className="btn sm" onClick={() => approve(p)}>{t('approve')}</button>}
                    {mine && p.approvalsRequired > p.approvals.length && (
                      <button className="btn sm ghost" onClick={() => approve(p, 'user:finance.manager@demo')}>{t('approveAs', { who: t('secondApprover') })}</button>
                    )}
                    {p.approvalsRequired > 1 && <span className="small soft">{t('needTwo')}</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {adding && <AddSupplier onClose={() => setAdding(false)} onDone={async () => { setAdding(false); await data.reload(); }} />}
      {paying && suppliers.length > 0 && (
        <NewPayment suppliers={suppliers} invoices={invoices.filter((i) => !i.paidAt && i.docType === 'I')}
          preInvoice={params.get('invoice') ?? undefined} preAmount={params.get('amount') ?? undefined}
          onClose={() => setPaying(false)} onDone={async () => { setPaying(false); await data.reload(); }} />
      )}
      {paying && suppliers.length === 0 && <AddSupplier onClose={() => setPaying(false)} onDone={async () => { await data.reload(); }} />}
    </>
  );
}

function AddSupplier({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const s = useSession();
  const errText = useErrorText();
  const [f, setF] = useState({ legalName: '', taxRegistrationNo: '', iban: '', accountName: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const ok = f.legalName.length > 1 && /^\d{9}$/.test(f.taxRegistrationNo) && isValidIban(f.iban) && f.accountName.length > 2;
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(undefined);
    try { await api.addSupplier(s.sme!.id, { ...f, iban: f.iban.replace(/\s+/g, '').toUpperCase() }); onDone(); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  const sample = () => setF({ legalName: 'Packaging Supplies (demo)', taxRegistrationNo: '400000001', iban: formatIban(makeIban('0003000100000000774410001')), accountName: 'Packaging Supplies' });
  return (
    <div className="sheet" role="dialog" aria-modal="true" onClick={onClose}>
      <form className="dialog" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>{t('supAdd')}</h2>
        <Field label={t('supName')}><input value={f.legalName} onChange={(e) => setF({ ...f, legalName: e.target.value })} /></Field>
        <div className="grid2f">
          <Field label={t('supTax')} hint={t('taxNoHint')}><input className="ltr" value={f.taxRegistrationNo} inputMode="numeric" onChange={(e) => setF({ ...f, taxRegistrationNo: e.target.value.replace(/\D/g, '').slice(0, 9) })} /></Field>
          <Field label={t('supAccName')}><input value={f.accountName} onChange={(e) => setF({ ...f, accountName: e.target.value })} /></Field>
        </div>
        <Field label={t('supIban')} hint={t('ibanHint')}><input className="ltr" value={f.iban} onChange={(e) => setF({ ...f, iban: e.target.value })} /></Field>
        <div><button type="button" className="btn link small" onClick={sample}>{t('ibanSample')}</button></div>
        {err && <div className="alertbox">{err}</div>}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn light" onClick={onClose}>{t('cancel')}</button>
          <button className="btn" disabled={!ok || busy}>{busy ? t('loading') : t('save')}</button>
        </div>
      </form>
    </div>
  );
}

function NewPayment({ suppliers, invoices, preInvoice, preAmount, onClose, onDone }: {
  suppliers: Supplier[]; invoices: { etaUuid: string; internalId?: string; net: number; counterparty?: string }[];
  preInvoice?: string; preAmount?: string; onClose: () => void; onDone: () => void;
}) {
  const { t, money } = useI18n();
  const s = useSession();
  const errText = useErrorText();
  const today = todayIso();
  const pre = invoices.find((i) => i.etaUuid === preInvoice);
  const [f, setF] = useState({
    supplierId: (pre && suppliers.find((x) => x.legalName === pre.counterparty)?.id) ?? suppliers[0].id,
    amount: preAmount ?? '', scheduledFor: today, etaInvoiceUuid: pre?.etaUuid ?? '',
    mode: 'own_funds' as SupplierPayment['mode'], repaymentDate: addDays(today, 60),
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const amount = Number(f.amount);
  const ok = amount > 0 && (f.mode === 'own_funds' || !!f.etaInvoiceUuid);

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(undefined);
    try {
      await api.createPayment(s.sme!.id, {
        supplierId: f.supplierId, amount, scheduledFor: f.scheduledFor, mode: f.mode,
        etaInvoiceUuid: f.etaInvoiceUuid || undefined, repaymentDate: f.mode === 'supplier_finance' ? f.repaymentDate : undefined,
      });
      onDone();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };

  return (
    <div className="sheet" role="dialog" aria-modal="true" onClick={onClose}>
      <form className="dialog" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>{t('payNew')}</h2>
        <Field label={t('payTo')}>
          <select value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value })}>
            {suppliers.map((x) => <option key={x.id} value={x.id}>{x.legalName}</option>)}
          </select>
        </Field>
        <Field label={t('payInvoice')}>
          <select value={f.etaInvoiceUuid} onChange={(e) => {
            const inv = invoices.find((i) => i.etaUuid === e.target.value);
            setF({ ...f, etaInvoiceUuid: e.target.value, amount: inv ? String(inv.net) : f.amount });
          }}>
            <option value="">{t('payNone')}</option>
            {invoices.map((i) => <option key={i.etaUuid} value={i.etaUuid}>{i.internalId} · {money(i.net)}</option>)}
          </select>
        </Field>
        <div className="grid2f">
          <Field label={t('payAmount')}><input className="ltr num" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value.replace(/[^\d.]/g, '') })} /></Field>
          <Field label={t('payDate')}><input className="ltr" type="date" min={today} value={f.scheduledFor} onChange={(e) => setF({ ...f, scheduledFor: e.target.value })} /></Field>
        </div>
        <Field label={t('payMode')}>
          <div className="stack" style={{ gap: 8 }}>
            {(['own_funds', 'supplier_finance'] as const).map((m) => (
              <label key={m} className={`radio-card${f.mode === m ? ' on' : ''}`}>
                <input type="radio" name="mode" checked={f.mode === m} onChange={() => setF({ ...f, mode: m })} />
                <span className="stack" style={{ gap: 2 }}><b>{t(m === 'own_funds' ? 'payOwn' : 'payFinance')}</b><span className="small soft">{t(m === 'own_funds' ? 'payOwnText' : 'payFinanceText')}</span></span>
              </label>
            ))}
          </div>
        </Field>
        {f.mode === 'supplier_finance' && (
          <Field label={t('repayDate')}><input className="ltr" type="date" min={addDays(today, 7)} max={addDays(today, 180)} value={f.repaymentDate} onChange={(e) => setF({ ...f, repaymentDate: e.target.value })} /></Field>
        )}
        {amount >= 100_000 && <div className="alertbox info small">{t('needTwo')}</div>}
        {err && <div className="alertbox">{err}</div>}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn light" onClick={onClose}>{t('cancel')}</button>
          <button className="btn" disabled={!ok || busy}>{busy ? t('loading') : t('paySubmit')}</button>
        </div>
      </form>
    </div>
  );
}
