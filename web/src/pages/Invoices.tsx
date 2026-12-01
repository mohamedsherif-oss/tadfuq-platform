import { useState } from 'react';
import { OfferFlow } from '../components/OfferFlow';
import { clean, GradePill } from '../components/ui';
import { useI18n } from '../i18n';
import { addDays, isActiveFinancing, isOpenReceivable, useData } from '../store';

export function Invoices() {
  const { t, money, date, reason } = useI18n();
  const { data } = useData();
  const [sel, setSel] = useState<Record<string, boolean>>({});
  const [offerFor, setOfferFor] = useState<string[]>();
  if (!data) return null;
  const { invoices, assessments, forecast, meta } = data;

  const rows = invoices
    .filter((i) => isOpenReceivable(i) || (i.financing && i.direction === 'receivable' && i.docType === 'I' && ['accepted', 'disbursed', 'settled'].includes(i.financing.status)))
    .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  const delay = (tax?: string) => forecast?.buyer_delays.find((b) => b.counterparty === tax)?.median_days_late ?? 0;
  const payout = (id: string) => { const a = assessments[id]; return a ? a.advance - a.discount - a.fee : 0; };
  const chosen = rows.filter((i) => sel[i.id] && assessments[i.id]?.eligible && !isActiveFinancing(i));

  return (
    <section className="stack" style={{ gap: 20 }}>
      <div><h1>{t('invTitle')}</h1><p className="sub">{t('invSub')}</p></div>
      <div className="card">
        <div className="scroll">
          <table>
            <thead><tr><th /><th>{t('colInvoice')}</th><th className="hide-s">{t('colDue')}</th><th className="hide-s">{t('colUsually')}</th><th className="r">{t('colAmount')}</th><th>{t('colStatus')}</th></tr></thead>
            <tbody>
              {rows.map((i) => {
                const a = assessments[i.id];
                const fin = isActiveFinancing(i) ? i.financing : undefined;
                const ok = Boolean(a?.eligible && !fin);
                const overdue = i.dueDate < meta.today;
                return (
                  <tr key={i.id} className={sel[i.id] && ok ? 'sel' : ''}>
                    <td><input type="checkbox" disabled={!ok} checked={Boolean(sel[i.id] && ok)} aria-label={t('selectInvoice', { id: i.internalId ?? i.etaUuid })} onChange={(e) => setSel({ ...sel, [i.id]: e.target.checked })} /></td>
                    <td className="who">
                      <b>{i.internalId}</b>
                      <small>{clean(i.counterparty)}{i.netAmount !== i.total && ` · ${t('lessCreditNote', { total: money(i.total), cn: money(i.total - i.netAmount) })}`}</small>
                    </td>
                    <td className="hide-s nowrap">{overdue ? <span className="why">{t('overdue')}</span> : date(i.dueDate)}</td>
                    <td className="hide-s note">{overdue ? t('notYetPaid') : t('around', { date: date(addDays(i.dueDate, Math.round(delay(i.counterpartyTaxNo)))) })}</td>
                    <td className="r">{money(i.netAmount)}</td>
                    <td>
                      {fin ? (
                        <span className={`pill ${fin.status === 'accepted' ? 'pC' : 'pF'}`}>{fin.status === 'accepted' ? t('awaitingApproval') : fin.status === 'settled' ? t('settled') : t('financed')}</span>
                      ) : a?.eligible ? (
                        <span className={`pill ${a.grade === 'A' ? 'pA' : a.grade === 'B' ? 'pF' : 'pC'}`}>{t('eligibleGrade', { g: a.grade ?? '' })}</span>
                      ) : a ? (
                        <><GradePill eligible={false} />{a.reasons.slice(0, 2).map((r) => <div key={r} className="why">{reason(r)}</div>)}</>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="row between" style={{ marginTop: 14 }}>
          <span className="note">{chosen.length ? t('selected', { n: chosen.length, amt: money(chosen.reduce((s, i) => s + payout(i.id), 0)) }) : t('selectHint')}</span>
          <button className="btn" type="button" disabled={!chosen.length} onClick={() => setOfferFor(chosen.map((i) => i.id))}>{t('getOffer')}</button>
        </div>
      </div>
      {offerFor && <OfferFlow invoiceIds={offerFor} onClose={() => { setOfferFor(undefined); setSel({}); }} />}
    </section>
  );
}
