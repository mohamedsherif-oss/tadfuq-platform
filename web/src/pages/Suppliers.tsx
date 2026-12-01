import { useState } from 'react';
import { ACTORS, api, type Invoice, type SupplierPayment } from '../api';
import { clean, useToast } from '../components/ui';
import { useI18n } from '../i18n';
import { addDays, ASSUMPTIONS, isOpenPayable, useData } from '../store';

const APPROVERS = [
  { actor: ACTORS.finance, key: 'whoFinance' as const },
  { actor: ACTORS.owner, key: 'whoOwner' as const },
];

export function Suppliers() {
  const { t, money, date } = useI18n();
  const { data, refresh } = useData();
  const toast = useToast();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  if (!data) return null;
  const { invoices, payments, suppliers, supplierQuotes, meta, sme } = data;
  const supplier = suppliers.find((s) => s.verification === 'verified' && s.screening === 'clear');
  const bills = invoices.filter((i) => i.direction === 'payable' && i.docType === 'I' && (isOpenPayable(i) || payments.some((p) => p.etaInvoiceUuid === i.etaUuid)))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  const act = async (id: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(id); setError(undefined);
    try { await fn(); if (done) toast(done); await refresh(); } catch (e) { setError((e as Error).message); } finally { setBusy(undefined); }
  };

  const create = (b: Invoice, mode: 'own_funds' | 'supplier_finance') => act(b.id, () => api.createSupplierPayment(sme.id, {
    supplierId: supplier!.id, amount: b.netAmount, etaInvoiceUuid: b.etaUuid, mode,
    scheduledFor: meta.today, repaymentDate: mode === 'supplier_finance' ? addDays(b.dueDate, ASSUMPTIONS.payLaterDays) : undefined,
  }));

  const approve = (b: Invoice, p: SupplierPayment, actor: string) => act(b.id, async () => {
    const r = await api.approveSupplierPayment(p.id, actor);
    if (r.status === 'submitted') toast(p.mode === 'supplier_finance' ? t('supplierPaying', { who: clean(b.counterparty), amt: money(p.amount) }) : t('paymentSent', { amt: money(p.amount) }));
  });

  return (
    <section className="stack" style={{ gap: 20 }}>
      <div><h1>{t('supTitle')}</h1><p className="sub">{t('supSub', { amt: money(meta.dualApprovalThreshold) })}</p></div>
      {error && <p className="banner">{t('errorPrefix')} {error}</p>}
      <div className="card"><div className="scroll"><table>
        <thead><tr><th>{t('colBill')}</th><th className="hide-s">{t('colDue')}</th><th className="r">{t('colAmount')}</th><th>{t('colAction')}</th></tr></thead>
        <tbody>
          {bills.length === 0 && <tr><td colSpan={4} className="note">{t('noBills')}</td></tr>}
          {bills.map((b) => {
            const p = payments.find((x) => x.etaInvoiceUuid === b.etaUuid && !['failed', 'cancelled'].includes(x.status));
            const q = supplierQuotes[b.etaUuid];
            let action;
            if (!p) {
              action = (
                <>
                  <div className="row">
                    <button className="btn small" type="button" disabled={!supplier || busy === b.id} onClick={() => create(b, 'own_funds')}>{t('payNow')}</button>
                    <button className="btn ghost small" type="button" disabled={!supplier || !q?.eligible || busy === b.id} onClick={() => create(b, 'supplier_finance')}>
                      {t('payLater', { date: date(addDays(b.dueDate, ASSUMPTIONS.payLaterDays)) })}
                    </button>
                  </div>
                  <div className="note">{q?.eligible ? t('payLaterCost', { amt: money(q.discount + q.fee, { decimals: true }) }) : t('payLaterNo')}</div>
                </>
              );
            } else if (p.status === 'pending_approval') {
              const need = APPROVERS.filter((a) => !p.approvals.some((x) => x.approverId === a.actor));
              const fin = p.financing;
              action = (
                <>
                  <div className="note" style={{ marginBottom: 6 }}>
                    {fin ? t('financedPending', { amt: money(p.amount + fin.discount + fin.fee, { decimals: true }), date: date(p.repaymentDate ?? b.dueDate) }) : t('ownPending')}
                    {' · '}{t('approvalsCount', { n: p.approvals.length, m: p.approvalsRequired })}
                  </div>
                  <div className="row">
                    {need.map((a) => <button key={a.actor} className="btn ghost small" type="button" disabled={busy === b.id} onClick={() => approve(b, p, a.actor)}>{t('approveAs', { who: t(a.key) })}</button>)}
                  </div>
                </>
              );
            } else {
              action = (
                <span className="row" style={{ gap: 8 }}>
                  <span className={`pill ${p.status === 'failed' ? 'pX' : 'pA'}`}>{p.status === 'submitted' || p.status === 'approved' ? t('sentToBank') : p.status === 'paid' ? t('paid') : t('failed')}</span>
                  <span className="note">{p.mode === 'supplier_finance' ? t('financedByTadfuq') : t('ownFunds')}</span>
                </span>
              );
            }
            return (
              <tr key={b.id}>
                <td className="who"><b>{b.internalId}</b><small>{clean(b.counterparty)}{supplier ? ` · ${t('accountVerified')}` : ''}</small></td>
                <td className="hide-s nowrap">{date(b.dueDate)}</td>
                <td className="r">{money(b.netAmount)}</td>
                <td>{action}</td>
              </tr>
            );
          })}
        </tbody>
      </table></div></div>
    </section>
  );
}
