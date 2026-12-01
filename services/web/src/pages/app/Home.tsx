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
  const s = useSession();
  const nav = useNavigate();
  const errText = useErrorText();
  const h = useLoad(() => api.home(), []);

  useDemoActions(h.data ? [
    ...h.data.cashOnTheWay.map((c) => ({ label: `${t('demoPayout')} · ${c.ref}`, run: async () => { await api.demo.payout(c.id); await h.reload(); } })),
    ...(h.data.nextRepayment ? [{ label: `${t('demoRepay')} · ${h.data.nextRepayment.ref}`, run: async () => { await api.demo.repay(h.data!.nextRepayment!.id); await h.reload(); } }] : []),
  ] : [], [h.data]);

  if (h.loading && !h.data) return <Loading />;
  if (!h.data) return <div className="alertbox">{errText(h.error)}</div>;
  const d = h.data;
  const name = (s.me?.user.fullName || '').split(' ')[0];
  const usedPct = d.limit ? Math.min(100, Math.round((d.used / d.limit) * 100)) : 0;
  const n = d.nextRepayment;

  return (
    <>
      <PageTop title={t('hello', { name: name || s.me?.sme?.legalName || '' })}>
        {d.terms && <span className="pill p-blue">{t(d.terms.model === 'advance' ? 'model_advance' : 'model_factoring')}</span>}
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
      <div className="home-grid">
        <div className="card stack">
          <span className="soft">{t('availableToFinance')}</span>
          <span className="big" style={{ color: 'var(--ink)' }}>{money(d.available)}</span>
          <div className="limitbar"><i style={{ width: `${usedPct}%` }} /></div>
          <span className="small soft">{t('ofLimit', { limit: money(d.limit), used: money(d.used) })}</span>
          <button className="btn lg" disabled={!!d.paused || d.ready.count === 0} onClick={() => nav('/app/finance')}>{t('financeInvoices')}</button>
          <span className="small soft">{d.ready.count ? t('readyCount', { n: num(d.ready.count), amount: money(d.ready.approxReceive) }) : t('noneReady')}</span>
        </div>
        <div className="stack">
          <div className="card stack">
            <span className="soft">{t('nextRepayment')}</span>
            {n ? (
              <Link to={`/app/advances/${n.id}`} className="plain stack" style={{ gap: 6 }}>
                {n.dueToday > 0 ? <><span className="big bad">{money(n.dueToday)}</span><span className="small">{t('dueTodayLabel')}{n.lateInterest > 0 ? ` · ${t('inclLate', { amount: money(n.lateInterest) })}` : ''}</span></>
                  : <><span className="big" style={{ color: 'var(--ink)' }}>{money(n.amount)}</span><span className="small">{date(n.date)} · {t('daysLeft', { n: num(n.daysLeft) })}</span></>}
                {n.model === 'advance' && n.dueToday === 0 && <span className="small soft">{t('settleTodayLabel')}: {money(n.settleToday)}</span>}
                <span className="small num">{ltr(n.ref)}</span>
              </Link>
            ) : <span className="soft small">{t('noAdvances')}</span>}
          </div>
          <div className="card stack">
            <span className="soft">{t('cashOnWay')}</span>
            {d.cashOnTheWay.length ? d.cashOnTheWay.map((c) => (
              <Link key={c.id} to={`/app/advances/${c.id}`} className="line plain"><span className="num">{ltr(c.ref)}</span><b className="good">{money(c.amount)}</b></Link>
            )) : <span className="small soft">–</span>}
          </div>
        </div>
      </div>
      <div className="grid2" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)' }}>
        <div className="card stack">
          <div className="row between"><h3>{t('readyToFinance')}</h3><Link to="/app/invoices" className="small">{t('pInvoices')}</Link></div>
          {d.readyList.length ? d.readyList.map((i) => (
            <div key={i.id} className="line"><span className="who"><b className="num">{i.internalId}</b><small>{i.counterparty} · {date(i.dueDate)}</small></span><b>{money(i.net)}</b></div>
          )) : <span className="small soft">{t('noneReady')}</span>}
        </div>
        <div className="card stack">
          <div className="row between"><h3>{t('recentAdvances')}</h3><Link to="/app/advances" className="small">{t('pAdvances')}</Link></div>
          {d.recent.length ? d.recent.map((a) => (
            <Link key={a.id} to={`/app/advances/${a.id}`} className="line plain">
              <span className="who"><b className="num">{ltr(a.ref)}</b><small>{money(a.advance)} · {date(a.repayDate)}</small></span><AdvanceStatus a={a} />
            </Link>
          )) : <span className="small soft">{t('noAdvances')}</span>}
        </div>
      </div>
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
