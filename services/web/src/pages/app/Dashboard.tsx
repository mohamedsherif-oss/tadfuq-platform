import { useState } from 'react';
import { useNavigate, useOutletContext } from 'react-router-dom';
import { api, type Invoice } from '../../api';
import { useI18n } from '../../i18n';
import { daysBetween, todayIso } from '../../lib';
import { loadCashSettings, useSession, type CashSettings } from '../../session';
import { ForecastChart } from '../../components/ForecastChart';
import { Loading, useErrorText } from '../../components/ui';
import { PageTop, useLoad } from './Layout';

export const defaultCash = (salaries: string): CashSettings => ({
  minBuffer: 50_000,
  recurring: [{ name: salaries, amount: 180_000, day_of_month: 25 }],
});

export function Dashboard() {
  const { t, money, date, num } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const errText = useErrorText();
  const { refreshOffers } = useOutletContext<{ refreshOffers: () => void }>();
  const sme = s.sme!;
  const cash = loadCashSettings(sme.id, defaultCash(t('defaultSalaries')));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  const d = useLoad(async () => {
    const [balance, invoices, requests] = await Promise.all([
      api.balance(sme.id).catch(() => undefined), api.invoices(sme.id), api.factoringList(sme.id),
    ]);
    const opening = balance?.balance ?? 0;
    const forecast = await api.forecast(sme.id, { openingBalance: opening, minBuffer: cash.minBuffer, recurringOutflows: cash.recurring }).catch((e) => e as Error);
    return { opening, invoices, requests, forecast };
  }, [sme.id]);

  if (d.loading && !d.data) return <Loading />;
  if (!d.data) return <div className="alertbox">{errText(d.error)}</div>;
  const { opening, invoices, requests, forecast } = d.data;
  const today = todayIso();
  const openRec = invoices.filter((i) => i.direction === 'receivable' && i.docType === 'I' && !i.paidAt);
  const owed = openRec.reduce((a, i) => a + i.net, 0);
  const overdue = openRec.filter((i) => i.dueDate < today).reduce((a, i) => a + i.net, 0);
  const financed = requests.filter((r) => r.status === 'disbursed').reduce((a, r) => a + r.advance, 0);
  const openCount = invoices.filter((i) => i.docType === 'I' && !i.paidAt).length;
  const fc = forecast instanceof Error ? undefined : forecast;
  const low = fc ? Math.min(...fc.daily.map((x) => x.p50)) : undefined;
  const gap = fc?.gaps[0];
  const cand = gap && fc?.financing_candidates.find((c) => c.covers_gap_starting === gap.start);
  const candInv = cand && invoices.find((i) => i.id === cand.receivable_id);
  const candFinanced = candInv?.financing && candInv.financing.status !== 'offered';
  const nameOf = (tax: string) => invoices.find((i) => i.counterpartyTaxNo === tax)?.counterparty ?? tax;

  const offerFor = async (inv: Invoice) => {
    if (inv.financing?.status === 'offered') { nav(`/app/financing/${inv.financing.requestId}`); return; }
    setBusy(true); setErr(undefined);
    try {
      const r = await api.createOffer(sme.id, [inv.id]);
      refreshOffers();
      if (r.offer) nav(`/app/financing/${r.offer.id}`, { state: { declined: r.declined } });
      else setErr(r.declined[0]?.reasons.join(' · '));
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };

  return (
    <>
      <PageTop title={t('dashTitle')} sub={t('dashSub', { n: num(openCount) })} />
      <div className="kpis">
        <div className="kpi"><span>{t('kpiCash')}</span><b className="num">{money(opening)}</b></div>
        <div className="kpi"><span>{t('kpiReceivable')}</span><b className="num">{money(owed)}</b></div>
        <div className="kpi"><span>{t('kpiOverdue')}</span><b className={`num${overdue ? ' bad' : ''}`}>{money(overdue)}</b></div>
        <div className="kpi"><span>{t('kpiLow')}</span><b className={`num${low !== undefined && low < cash.minBuffer ? ' bad' : ' good'}`}>{low !== undefined ? money(low) : '–'}</b></div>
        {financed > 0 && <div className="kpi"><span>{t('kpiFinanced')}</span><b className="num">{money(financed)}</b></div>}
      </div>
      <div className="grid2">
        <div className="card">
          {fc ? (
            <>
              <ForecastChart data={fc} buffer={cash.minBuffer} />
              <div className="legend">
                <span><i style={{ background: '#1F5FA8', height: 3 }} />{t('legendLikely')}</span>
                <span><i style={{ background: '#d6e4f5' }} />{t('legendRange')}</span>
                <span><i style={{ background: 'repeating-linear-gradient(90deg,#c8362b 0 6px,transparent 6px 10px)', height: 2 }} />{t('legendBuffer')}</span>
                <span><i style={{ background: '#fdecea' }} />{t('legendGap')}</span>
                <span className="small" style={{ marginInlineStart: 'auto' }}>{t('model', { v: fc.model_version })}</span>
              </div>
            </>
          ) : <div className="alertbox">{t('forecastError')}</div>}
        </div>
        <div className="stack">
          {gap ? (
            <div className="alert">
              <h3>{t('gapTitle', { date: date(gap.start) })}</h3>
              <p>{t('gapText', { amount: money(gap.shortfall), buffer: money(cash.minBuffer), reason: t('gapReasonSalaries') })}</p>
              {candInv && !candFinanced && (
                <>
                  <p><b>{t('gapFix', { invoice: candInv.internalId ?? '', buyer: candInv.counterparty ?? '' })}</b></p>
                  <button className="btn" disabled={busy} onClick={() => offerFor(candInv)}>{busy ? t('loading') : t('gapCta')}</button>
                </>
              )}
              {err && <div className="alertbox" style={{ background: '#fff' }}>{err}</div>}
            </div>
          ) : fc && (
            <div className="alert ok"><h3>{t('noGapTitle')}</h3><p>{t('noGapText')}</p></div>
          )}
          {fc && fc.buyer_delays.length > 0 && (
            <div className="card stack">
              <h3>{t('buyersTitle')}</h3>
              {fc.buyer_delays.map((b) => (
                <div key={b.counterparty} className="line">
                  <span className="who"><b>{nameOf(b.counterparty)}</b><small>{t('buyerSamples', { n: num(b.samples) })}</small></span>
                  <span className={`pill ${b.median_days_late <= 5 ? 'p-green' : b.median_days_late <= 30 ? 'p-amber' : 'p-red'}`}>
                    {b.median_days_late <= 0 ? t('buyerOnTime') : t('buyerLate', { d: num(b.median_days_late) })}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {fc && <UpcomingTable invoices={openRec} today={today} />}
    </>
  );
}

function UpcomingTable({ invoices, today }: { invoices: Invoice[]; today: string }) {
  const { t, money, date, num } = useI18n();
  const rows = [...invoices].sort((a, b) => a.dueDate.localeCompare(b.dueDate)).slice(0, 6);
  if (!rows.length) return null;
  return (
    <div className="card stack">
      <h3>{t('kpiReceivable')}</h3>
      <div className="scroll">
        <table>
          <thead><tr><th>{t('colInvoice')}</th><th>{t('colCounterparty')}</th><th>{t('colDue')}</th><th className="r">{t('colAmount')}</th><th>{t('colStatus')}</th></tr></thead>
          <tbody>
            {rows.map((i) => {
              const late = daysBetween(i.dueDate, today);
              return (
                <tr key={i.id}>
                  <td className="num">{i.internalId}</td>
                  <td>{i.counterparty}</td>
                  <td>{date(i.dueDate)}</td>
                  <td className="r">{money(i.net)}</td>
                  <td>{i.financing && i.financing.status !== 'offered' ? <span className="pill p-blue">{t('stFinanced')}</span>
                    : late > 0 ? <span className="pill p-red">{t('stOverdue', { d: num(late) })}</span>
                    : <span className="pill p-grey">{t('stOpen')}</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
