import { useState } from 'react';
import { ForecastChart } from '../components/Chart';
import { OfferFlow } from '../components/OfferFlow';
import { clean } from '../components/ui';
import { useI18n } from '../i18n';
import { ASSUMPTIONS, isActiveFinancing, isOpenPayable, isOpenReceivable, useData } from '../store';

export function CashFlow() {
  const { t, money, moneyShort, date, lang } = useI18n();
  const { data } = useData();
  const [offerFor, setOfferFor] = useState<string[]>();
  if (!data) return null;
  const { forecast, invoices, assessments, payments } = data;
  const buffer = money(ASSUMPTIONS.minBuffer);

  const owed = invoices.filter((i) => isOpenReceivable(i) && !isActiveFinancing(i)).reduce((a, i) => a + i.netAmount, 0);
  const owe = invoices.filter((i) => isOpenPayable(i) && !payments.some((p) => p.etaInvoiceUuid === i.etaUuid && p.status === 'submitted')).reduce((a, i) => a + i.netAmount, 0);
  const pending = data.requests.filter((r) => r.kind === 'factoring' && r.status === 'accepted');

  if (!forecast) {
    return (
      <section className="stack">
        <h1>{t('navCash')}</h1>
        <p className="banner">{t('forecastFailed')}</p>
      </section>
    );
  }

  const p50 = forecast.daily.map((d) => d.p50);
  const low = Math.min(...p50);
  const lowDate = forecast.daily[p50.indexOf(low)]?.date;
  const [first, second] = forecast.gaps;

  // Invoices the forecast proposes to factor, limited to those the credit engine says it can finance.
  const recs = forecast.financing_candidates
    .map((c) => invoices.find((i) => i.id === c.receivable_id))
    .filter((i): i is NonNullable<typeof i> => Boolean(i && assessments[i.id]?.eligible && !isActiveFinancing(i)))
    .filter((i, k, arr) => arr.findIndex((x) => x.id === i.id) === k);
  const recPayout = recs.reduce((a, i) => { const q = assessments[i.id]; return a + q.advance - q.discount - q.fee; }, 0);
  const coverBuyers = [...new Set(recs.map((i) => clean(i.counterparty)))];

  const delays = new Map(forecast.buyer_delays.map((b) => [b.counterparty, b]));
  const buyers = [...new Map(invoices.filter(isOpenReceivable).map((i) => [i.counterpartyTaxNo, i.counterparty])).entries()];
  const bills = invoices.filter((i) => isOpenPayable(i));

  return (
    <section className="stack" style={{ gap: 20 }}>
      <div>
        <h1>{first ? t('cashGapTitle', { amt: moneyShort(first.shortfall), date: date(first.start) }) : t('cashOkTitle')}</h1>
        <p className="sub">
          {first
            ? t('cashGapSub', { buffer, date: date(first.start, { year: true }) })
              + (second ? t('cashGapSubAgain', { date: date(second.start, { year: true }) }) : '')
              + (coverBuyers.length ? t('cashGapCover', { buyers: coverBuyers.join(lang === 'ar' ? ' و' : ' and ') }) : '')
            : t('cashOkSub')}
        </p>
      </div>

      <div className="kpis">
        <div className="kpi"><span>{t('kpiCash')}</span><b className="num">{money(p50[0])}</b></div>
        <div className="kpi"><span>{t('kpiLowest')}</span><b className={`num ${low < ASSUMPTIONS.minBuffer ? 'bad' : 'good'}`}>{money(low)}</b></div>
        <div className="kpi"><span>{t('kpiOwed')}</span><b className="num">{money(owed)}</b></div>
        <div className="kpi"><span>{t('kpiOwe')}</span><b className="num">{money(owe)}</b></div>
      </div>

      <div className="grid2">
        <div className="card">
          <div className="row between"><h2>{t('next90')}</h2><span className="note">{t('chartNote')}</span></div>
          <ForecastChart forecast={forecast} buffer={ASSUMPTIONS.minBuffer} />
          <div className="legend">
            <span><i style={{ background: 'var(--blue)' }} />{t('legendExpected')}</span>
            <span><i style={{ background: 'var(--band)' }} />{t('legendRange')}</span>
            <span><i style={{ background: 'var(--redbg)', border: '1.5px dashed var(--red)' }} />{t('legendBuffer', { buffer })}</span>
          </div>
        </div>

        <div className="stack">
          {pending.length > 0 ? (
            <div className="alert wait">
              <h3>{t('alertPendingTitle')}</h3>
              <p>{t('alertPendingBody')}</p>
              <a className="btn ghost" href="#/financing" style={{ alignSelf: 'flex-start' }}>{t('seeFinancing')}</a>
            </div>
          ) : first && recs.length ? (
            <div className="alert">
              <h3>{t('alertCoverTitle')}</h3>
              <p>{t('alertCoverBody', { n: recs.length === 1 ? t('oneInvoice') : t('nInvoices', { n: recs.length }), amt: money(recPayout) })}</p>
              <p className="note" style={{ color: 'inherit' }}>{recs.map((i) => <span key={i.id} style={{ display: 'block' }}>{i.internalId} · {clean(i.counterparty)}</span>)}</p>
              <div className="row">
                <button className="btn" type="button" onClick={() => setOfferFor(recs.map((i) => i.id))}>{t('seeOffer')}</button>
                <a className="btn ghost" href="#/invoices">{t('chooseInvoices')}</a>
              </div>
            </div>
          ) : first ? (
            <div className="alert">
              <h3>{t('alertSmallTitle')}</h3>
              <p>{t('alertSmallBody', { amt: money(low), date: date(lowDate) })}</p>
              <a className="btn ghost" href="#/suppliers" style={{ alignSelf: 'flex-start' }}>{t('navSuppliers')}</a>
            </div>
          ) : (
            <div className="alert ok">
              <h3>{t('alertOkTitle')}</h3>
              <p>{t('alertOkBody', { buffer })}</p>
            </div>
          )}

          <div className="card">
            <h3 style={{ margin: '0 0 8px', fontSize: 17 }}>{t('driversTitle')}</h3>
            <div style={{ fontSize: 14 }}>
              <div className="line"><span>{t('driverOpening')}</span><span className="note" style={{ textAlign: 'end' }}>{t('driverOpeningVal', { amt: money(ASSUMPTIONS.openingBalance) })}</span></div>
              <div className="line"><span>{t('driverSalaries')}</span><span className="note" style={{ textAlign: 'end' }}>{t('driverSalariesVal', { amt: money(ASSUMPTIONS.salaries) })}</span></div>
              {buyers.map(([tax, name]) => {
                const d = tax ? delays.get(tax) : undefined;
                const overdue = invoices.some((i) => i.counterpartyTaxNo === tax && isOpenReceivable(i) && i.dueDate < data.meta.today);
                const text = !d ? '' : overdue && d.median_days_late > 45 ? t('driverBuyerOverdue')
                  : d.median_days_late <= 5 ? t('driverBuyerOnTime', { n: d.samples }) : t('driverBuyer', { n: d.samples, d: Math.round(d.median_days_late) });
                return <div className="line" key={tax}><span>{clean(name)}</span><span className="note" style={{ textAlign: 'end' }}>{text}</span></div>;
              })}
              {bills.length > 0 && (
                <div className="line"><span>{clean(bills[0].counterparty)}</span><span className="note" style={{ textAlign: 'end' }}>{t('driverBills', { dates: bills.map((b) => date(b.dueDate)).join(' · ') })}</span></div>
              )}
            </div>
            <p className="note" style={{ margin: '8px 0 0' }}>{t('modelLine', { model: forecast.model_version })}</p>
          </div>
        </div>
      </div>
      {offerFor && <OfferFlow invoiceIds={offerFor} onClose={() => setOfferFor(undefined)} />}
    </section>
  );
}
