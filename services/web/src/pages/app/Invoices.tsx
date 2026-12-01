import { useState } from 'react';
import { Link, useNavigate, useOutletContext } from 'react-router-dom';
import { api, type Invoice } from '../../api';
import { useI18n } from '../../i18n';
import { addDays, daysBetween, todayIso } from '../../lib';
import { useSession } from '../../session';
import { Loading, useErrorText, useToast } from '../../components/ui';
import { PageTop, useLoad } from './Layout';

const financeable = (i: Invoice) => i.direction === 'receivable' && i.docType === 'I' && !i.paidAt && !i.financing;

export function Invoices() {
  const { t, money, date, num } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const errText = useErrorText();
  const { refreshOffers } = useOutletContext<{ refreshOffers: () => void }>();
  const sme = s.sme!;
  const [tab, setTab] = useState<'receivable' | 'payable'>('receivable');
  const [showPaid, setShowPaid] = useState(false);
  const [sel, setSel] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [declined, setDeclined] = useState<{ invoice?: Invoice; reasons: string[] }[]>();
  const inv = useLoad(() => api.invoices(sme.id), [sme.id]);
  const today = todayIso();

  if (inv.loading && !inv.data) return <Loading />;
  if (!inv.data) return <div className="alertbox">{errText(inv.error)}</div>;
  const rows = inv.data.filter((i) => i.direction === tab && (showPaid || !i.paidAt));
  const chosen = inv.data.filter((i) => sel.includes(i.id));
  const total = chosen.reduce((a, i) => a + i.net, 0);

  const sync = async () => {
    try { const r = await api.syncEta(sme.id, addDays(today, -400), today); toast(t('syncDone', { n: num(r.created) })); await inv.reload(); }
    catch (e) { toast(errText(e)); }
  };

  const getOffer = async () => {
    setBusy(true);
    try {
      const r = await api.createOffer(sme.id, sel);
      refreshOffers();
      if (r.offer) { nav(`/app/financing/${r.offer.id}`, { state: { declined: r.declined } }); return; }
      setDeclined(r.declined.map((d) => ({ invoice: inv.data!.find((i) => i.id === d.invoiceId), reasons: d.reasons })));
      await inv.reload();
      setSel([]);
    } catch (e) { toast(errText(e)); } finally { setBusy(false); }
  };

  const status = (i: Invoice) => {
    if (i.docType !== 'I') return <span className="pill p-grey">{t('stCredit')}</span>;
    if (i.financing?.status === 'offered') return <Link to={`/app/financing/${i.financing.requestId}`} className="pill p-amber">{t('stOffered')}</Link>;
    if (i.financing) return <Link to={`/app/financing/${i.financing.requestId}`} className="pill p-blue">{t('stFinanced')}</Link>;
    if (i.paidAt) return <span className="pill p-green">{t('stPaid')}</span>;
    const late = daysBetween(i.dueDate, today);
    return late > 0 ? <span className="pill p-red">{t('stOverdue', { d: num(late) })}</span> : <span className="pill p-grey">{t('stOpen')}</span>;
  };

  return (
    <>
      <PageTop title={t('invTitle')} sub={t('invSub')}>
        <button className="btn ghost" onClick={sync}>{t('syncNow')}</button>
      </PageTop>
      <div className="card stack">
        <div className="row between">
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'receivable'} className={tab === 'receivable' ? 'on' : ''} onClick={() => { setTab('receivable'); setSel([]); }}>{t('tabReceivable')}</button>
            <button role="tab" aria-selected={tab === 'payable'} className={tab === 'payable' ? 'on' : ''} onClick={() => { setTab('payable'); setSel([]); }}>{t('tabPayable')}</button>
          </div>
          <label className="check small"><input type="checkbox" checked={showPaid} onChange={(e) => setShowPaid(e.target.checked)} />{t('showPaid')}</label>
        </div>
        {rows.length === 0 ? <div className="empty">{t('noInvoices')}</div> : (
          <div className="scroll">
            <table>
              <thead><tr>
                {tab === 'receivable' && <th style={{ width: 36 }}><span className="sr-only">select</span></th>}
                <th>{t('colInvoice')}</th><th>{t(tab === 'receivable' ? 'colCounterparty' : 'colSupplier')}</th>
                <th className="hide-s">{t('colIssued')}</th><th>{t('colDue')}</th><th className="r">{t('colAmount')}</th><th>{t('colStatus')}</th>
                {tab === 'payable' && <th />}
              </tr></thead>
              <tbody>
                {rows.map((i) => (
                  <tr key={i.id} className={sel.includes(i.id) ? 'sel' : ''}>
                    {tab === 'receivable' && <td>{financeable(i) && <input type="checkbox" aria-label={i.internalId} checked={sel.includes(i.id)} onChange={(e) => setSel(e.target.checked ? [...sel, i.id] : sel.filter((x) => x !== i.id))} />}</td>}
                    <td className="who"><b className="num">{i.internalId}</b><small className="num">{i.etaUuid.slice(0, 18)}</small></td>
                    <td>{i.counterparty}</td>
                    <td className="hide-s">{date(i.issuedAt)}</td>
                    <td>{i.docType === 'I' ? date(i.dueDate) : '–'}</td>
                    <td className="r">{i.docType === 'C' ? money(-i.total) : money(i.net)}{i.net !== i.total && i.docType === 'I' && <div className="small soft">{money(i.total)}</div>}</td>
                    <td>{status(i)}</td>
                    {tab === 'payable' && <td>{!i.paidAt && i.docType === 'I' && <Link className="btn sm ghost" to={`/app/suppliers?invoice=${encodeURIComponent(i.etaUuid)}&amount=${i.net}`}>{t('payThis')}</Link>}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {sel.length > 0 && (
        <div className="sticky-bar">
          <span>{t('selected', { n: num(sel.length), amount: money(total) })}</span>
          <button className="btn" disabled={busy} onClick={getOffer}>{busy ? t('loading') : t('getOffer')}</button>
        </div>
      )}
      {declined && (
        <div className="sheet" role="dialog" aria-modal="true" onClick={() => setDeclined(undefined)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <h2>{t('declinedTitle')}</h2>
            {declined.map((d, k) => (
              <div key={k} className="panel stack" style={{ gap: 6 }}>
                <b className="num">{d.invoice?.internalId} · {d.invoice?.counterparty}</b>
                <ul style={{ margin: 0, paddingInlineStart: 18 }}>{d.reasons.map((r) => <li key={r} className="small bad">{r}</li>)}</ul>
              </div>
            ))}
            <button className="btn" onClick={() => setDeclined(undefined)}>{t('close')}</button>
          </div>
        </div>
      )}
    </>
  );
}
