import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type Advance, type Invoice } from '../../api';
import { useI18n, ltr } from '../../i18n';
import { daysBetween, todayIso } from '../../lib';
import { useSession } from '../../session';
import { useDemoActions } from '../../components/Demo';
import { Loading, useErrorText, useLoad, useToast } from '../../components/ui';
import { PageTop } from './Layout';

export const statusPill = (a: Pick<Advance, 'status' | 'inDefault'>) =>
  a.inDefault && a.status !== 'repaid' ? 'p-red' : ({ quoted: 'p-grey', paying_out: 'p-amber', active: 'p-blue', overdue: 'p-red', repaid: 'p-green', cancelled: 'p-grey' } as const)[a.status];

export function AdvanceStatus({ a }: { a: Pick<Advance, 'status' | 'inDefault'> }) {
  const { t, tk } = useI18n();
  return <span className={`pill ${statusPill(a)}`}>{a.inDefault && a.status !== 'repaid' ? t('inDefault') : tk(`as_${a.status}`)}</span>;
}

export function Home() {
  const { t, money, date, num } = useI18n();
  const nav = useNavigate();
  const errText = useErrorText();
  const h = useLoad(() => api.home(), []);
  const adv = useLoad(() => api.advances(), []);

  useDemoActions(h.data ? [
    ...h.data.cashOnTheWay.map((c) => ({ label: `${t('demoPayout')} · ${c.ref}`, run: async () => { await api.demo.payout(c.id); await h.reload(); await adv.reload(); } })),
    ...(h.data.nextRepayment ? [{ label: `${t('demoRepay')} · ${h.data.nextRepayment.ref}`, run: async () => { await api.demo.repay(h.data!.nextRepayment!.id); await h.reload(); await adv.reload(); } }] : []),
  ] : [], [h.data]);

  if (h.loading && !h.data) return <Loading />;
  if (!h.data) return <div className="alertbox">{errText(h.error)}</div>;
  const d = h.data;
  const n = d.nextRepayment;
  const open = (adv.data ?? d.recent).filter((a) => ['paying_out', 'active', 'overdue'].includes(a.status));
  const pastDue = open.filter((a) => a.status === 'overdue' || a.inDefault).reduce((sum, a) => sum + a.balances.dueToday, 0);
  const pending = d.cashOnTheWay.reduce((sum, c) => sum + c.amount, 0);
  const buyers = (a: Advance) => [...new Set(a.invoices.map((i) => i.counterparty).filter(Boolean))].join(', ') || '–';

  return (
    <>
      <PageTop title={t('ovTitle')} sub={t('asOf', { date: date(todayIso()) })}>
        <button className="btn" disabled={!!d.paused || d.ready.count === 0} onClick={() => nav('/app/finance')}>{t('financeInvoices')}</button>
      </PageTop>
      {d.paused && (
        <div className="alert stack">
          <h3>{t('pausedTitle')}</h3><p>{t('pausedText')}</p>
          <div className="row">{d.inDefault.map((x) => <Link key={x.id} to={`/app/advances/${x.id}`} className="btn sm">{ltr(x.ref)}</Link>)}
            <a className="btn sm ghost" href="https://wa.me/201000000000" target="_blank" rel="noreferrer">{t('talkToUs')}</a><a className="btn sm light" href="tel:+20200000000">{t('call')}</a></div>
        </div>
      )}
      {d.payoutAccount && d.payoutAccount.status === 'sent' && (
        <div className="alertbox warn row between"><span>{t('ttWaitingTitle')}</span><Link className="btn sm" to="/app/account#payout">{t('ttWaitingCta')}</Link></div>
      )}
      <div className="kpis">
        <Link to="/app/invoices" className="kpi plain"><span>{t('kEligible')}</span><b className="num">{money(d.ready.total)}</b><small>{d.ready.count ? t('eligibleSub', { n: num(d.ready.count), amount: money(d.ready.approxReceive) }) : t('noneReady')}</small></Link>
        <div className="kpi"><span>{t('kPending')}</span><b className="num">{money(pending)}</b><small>{d.cashOnTheWay.length ? d.cashOnTheWay.map((c) => ltr(c.ref)).join(', ') : t('kNone')}</small></div>
        {n ? (
          <Link to={`/app/advances/${n.id}`} className="kpi plain"><span>{t('kNext')}</span><b className={`num ${n.dueToday > 0 ? 'bad' : ''}`}>{money(n.dueToday > 0 ? n.dueToday : n.amount)}</b>
            <small>{n.dueToday > 0 ? `${t('dueTodayLabel')}${n.lateInterest > 0 ? ` · ${t('inclLate', { amount: money(n.lateInterest) })}` : ''}` : `${date(n.date)} · ${t('daysLeft', { n: num(n.daysLeft) })}`} · {ltr(n.ref)}</small></Link>
        ) : <div className="kpi"><span>{t('kNext')}</span><b className="num soft">–</b><small>{t('noAdvances')}</small></div>}
        <div className={`kpi ${pastDue > 0 ? 'kpi-bad' : ''}`}><span>{t('kPastDue')}</span><b className={`num ${pastDue > 0 ? 'bad' : ''}`}>{money(pastDue)}</b><small>{pastDue > 0 ? open.filter((a) => a.status === 'overdue' || a.inDefault).map((a) => ltr(a.ref)).join(', ') : t('kNone')}</small></div>
      </div>

      <section className="card flush">
        <div className="card-h"><h3>{t('openPositions')}</h3><Link to="/app/advances" className="small">{t('viewAll')}</Link></div>
        {open.length ? (
          <div className="scroll"><table>
            <thead><tr><th>{t('colRef')}</th><th>{t('colBuyer')}</th><th className="hide-s">{t('colRepayDate')}</th><th className="r">{t('colFinanced')}</th><th className="r">{t('colOutstanding')}</th><th>{t('colStatus')}</th></tr></thead>
            <tbody>{open.map((a) => (
              <tr key={a.id} className="clickable" onClick={() => nav(`/app/advances/${a.id}`)}>
                <td><Link to={`/app/advances/${a.id}`} className="num ref">{ltr(a.ref)}</Link></td>
                <td>{buyers(a)}</td>
                <td className="hide-s">{date(a.repayDate)}</td>
                <td className="r num">{money(a.advance)}</td>
                <td className={`r num ${a.balances.dueToday > 0 ? 'bad' : ''}`}>{money(a.balances.dueToday > 0 ? a.balances.dueToday : a.balances.scheduledRepay)}</td>
                <td><AdvanceStatus a={a} /></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="empty">{t('noAdvances')}</p>}
      </section>

      <section className="card flush">
        <div className="card-h"><h3>{t('readyToFinance')}</h3><Link to="/app/invoices" className="small">{t('viewAll')}</Link></div>
        {d.readyList.length ? (
          <div className="scroll"><table>
            <thead><tr><th>{t('colInvoice')}</th><th>{t('colBuyer')}</th><th>{t('colDue')}</th><th className="r">{t('colAmount')}</th></tr></thead>
            <tbody>{d.readyList.map((i) => (
              <tr key={i.id}><td className="num">{i.internalId}</td><td>{i.counterparty}</td><td>{date(i.dueDate)}</td><td className="r num">{money(i.net)}</td></tr>
            ))}</tbody>
          </table></div>
        ) : <p className="empty">{t('noneReady')}</p>}
      </section>
    </>
  );
}

// --- Invoices -----------------------------------------------------------------------------
type Filter = 'all' | 'eligible' | 'financed' | 'repaid' | 'not_eligible' | 'payable';

export function Invoices() {
  const { t, tk, money, date, num } = useI18n();
  const s = useSession();
  const toast = useToast();
  const errText = useErrorText();
  const nav = useNavigate();
  const inv = useLoad(() => api.invoices(), []);
  const [filter, setFilter] = useState<Filter>('all');
  const active = s.me?.sme?.status === 'active';
  const today = todayIso();

  useDemoActions(inv.data && active ? [{
    label: t('demoCredit'), run: async () => {
      const target = inv.data!.find((i) => i.advance && ['active', 'overdue'].includes(i.advance.status));
      if (!target) throw new Error('No financed invoice to credit');
      await api.demo.creditNote(target.id, Math.round(target.net * 0.1));
      await inv.reload();
    },
  }] : [], [inv.data]);

  if (inv.loading && !inv.data) return <Loading />;
  if (!inv.data) return <div className="alertbox">{errText(inv.error)}</div>;
  const sales = inv.data.filter((i) => i.direction === 'receivable');
  const rows = filter === 'payable' ? inv.data.filter((i) => i.direction === 'payable')
    : sales.filter((i) => filter === 'all' ? true : filter === 'eligible' ? i.eligible : filter === 'financed' ? i.advance && i.advance.status !== 'repaid'
      : filter === 'repaid' ? i.advance?.status === 'repaid' : i.docType === 'I' && !i.eligible && !i.paidAt && !i.advance);
  const sync = async () => { try { const r = await api.sync(); toast(t('syncDone', { n: num(r.created) })); await inv.reload(); } catch (e) { toast(errText(e)); } };

  const status = (i: Invoice) => {
    if (i.docType !== 'I') return <span className="pill p-grey">{t('stCredit')}</span>;
    if (i.advance) return <Link to={`/app/advances/${i.advance.id}`} className={`pill ${statusPill({ status: i.advance.status })}`}>{ltr(i.advance.ref)}</Link>;
    if (i.paidAt) return <span className="pill p-green">{t('stPaid')}</span>;
    if (i.eligible) return <span className="pill p-blue">{t('stEligible')}</span>;
    if (!i.reasons.length) return <span className="pill p-grey">{i.dueDate < today ? `${num(daysBetween(i.dueDate, today))} ${t('days')}` : '–'}</span>;
    return <span className="reasons">{i.reasons.map((r) => <span key={r.code} className="pill p-amber">{tk(`r_${r.code}`)}</span>)}</span>;
  };

  return (
    <>
      <PageTop title={t('pInvoices')} sub={t('invSub')}>
        <button className="btn ghost" onClick={sync}>{t('syncNow')}</button>
        {active && <button className="btn" onClick={() => nav('/app/finance')}>{t('financeInvoices')}</button>}
      </PageTop>
      {!active && <div className="alertbox info">{t('notActiveYet')}</div>}
      <div className="card stack">
        <div className="tabs" role="tablist">
          {(['all', 'eligible', 'financed', 'repaid', 'not_eligible', 'payable'] as Filter[]).map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>{tk(`f_${f}`)}</button>
          ))}
        </div>
        <div className="scroll">
          <table>
            <thead><tr><th>{t('colInvoice')}</th><th>{t(filter === 'payable' ? 'colSupplier' : 'colClient')}</th><th className="hide-s">{t('colIssued')}</th><th>{t('colDue')}</th><th className="r">{t('colAmount')}</th><th>{t('colStatus')}</th>{filter === 'payable' && <th />}</tr></thead>
            <tbody>
              {rows.map((i) => (
                <tr key={i.id}>
                  <td className="who"><b className="num">{i.internalId}</b><small className="num">{i.etaUuid.slice(-14)}</small></td>
                  <td>{i.counterparty}</td>
                  <td className="hide-s">{date(i.issuedAt)}</td>
                  <td>{i.docType === 'I' ? date(i.dueDate) : '–'}</td>
                  <td className="r">{i.docType === 'C' ? money(-i.total) : money(i.net)}{i.net !== i.total && i.docType === 'I' && <div className="small soft">{money(i.total)}</div>}</td>
                  <td>{status(i)}</td>
                  {filter === 'payable' && <td>{!i.paidAt && i.docType === 'I' && <Link className="btn sm ghost" to={`/app/suppliers?invoice=${encodeURIComponent(i.etaUuid)}&amount=${i.net}`}>{t('payThis')}</Link>}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <details className="card"><summary><b>{t('registryNote')}</b></summary><p className="soft small" style={{ marginTop: 8 }}>{t('registryText')}</p></details>
    </>
  );
}
