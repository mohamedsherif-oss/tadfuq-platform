import { Link, useParams } from 'react-router-dom';
import { api } from '../../api';
import { useI18n, ltr } from '../../i18n';
import { useDemoActions } from '../../components/Demo';
import { Checks, Loading, useErrorText, useLoad, useToast } from '../../components/ui';
import { AdvanceStatus } from './Home';
import { PageTop } from './Layout';

export function AdvancesList() {
  const { t, money, date } = useI18n();
  const errText = useErrorText();
  const l = useLoad(() => api.advances(), []);
  if (l.loading && !l.data) return <Loading />;
  if (!l.data) return <div className="alertbox">{errText(l.error)}</div>;
  return (
    <>
      <PageTop title={t('pAdvances')} sub={t('advSubList')}><Link className="btn" to="/app/finance">{t('financeInvoices')}</Link></PageTop>
      <div className="card">
        {l.data.length === 0 ? <div className="empty">{t('noAdvances')}</div> : (
          <div className="scroll">
            <table>
              <thead><tr><th>{t('repayRef')}</th><th className="hide-s">{t('colClient')}</th><th className="r">{t('advanceAmt')}</th><th className="r">{t('toRepay')}</th><th className="r">{t('overdueAmt')}</th><th>{t('repayDate')}</th><th>{t('colStatus')}</th></tr></thead>
              <tbody>
                {l.data.map((a) => (
                  <tr key={a.id}>
                    <td><Link to={`/app/advances/${a.id}`} className="num"><b>{ltr(a.ref)}</b></Link><div className="small soft">{t(a.model === 'advance' ? 'model_advance' : 'model_factoring')}</div></td>
                    <td className="hide-s">{[...new Set(a.invoices.map((i) => i.counterparty))].join(', ')}</td>
                    <td className="r">{money(a.advance)}</td>
                    <td className="r">{['active', 'overdue'].includes(a.status) ? money(a.balances.settleToday) : '–'}</td>
                    <td className="r">{a.balances.dueToday > 0 ? <b className="bad">{money(a.balances.dueToday)}</b> : '–'}</td>
                    <td>{date(a.balances.effectiveDue)}</td>
                    <td><AdvanceStatus a={a} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

export function AdvancePage() {
  const { t, tk, money, date, dateTime, pct, num } = useI18n();
  const { id } = useParams();
  const toast = useToast();
  const errText = useErrorText();
  const r = useLoad(() => api.advance(id!), [id]);

  useDemoActions(r.data ? [
    ...(r.data.status === 'paying_out' ? [{ label: t('demoPayout'), run: async () => { await api.demo.payout(r.data!.id); await r.reload(); } }] : []),
    ...(['active', 'overdue'].includes(r.data.status) ? [
      { label: t('demoRepayPart'), run: async () => { await api.demo.repay(r.data!.id, Math.min(50_000, r.data!.balances.settleToday)); await r.reload(); } },
      { label: t('demoRepay'), run: async () => { await api.demo.repay(r.data!.id); await r.reload(); } },
      { label: t('demoCredit'), run: async () => { const i = r.data!.invoices[0]; await api.demo.creditNote(i.id, Math.round(i.net * 0.1)); await r.reload(); } },
    ] : []),
  ] : [], [r.data]);

  if (r.loading && !r.data) return <Loading />;
  if (!r.data) return <div className="alertbox">{errText(r.error)}</div>;
  const a = r.data;
  const b = a.balances;
  const open = ['active', 'overdue'].includes(a.status);
  const copy = (s: string) => { void navigator.clipboard?.writeText(s).then(() => toast(t('copied'))); };

  return (
    <>
      <PageTop title={ltr(a.ref)} sub={`${t(a.model === 'advance' ? 'model_advance' : 'model_factoring')} · ${money(a.advance)}`}>
        <AdvanceStatus a={a} />
        {b.daysPastDue > 0 && <span className="pill p-red">{t('daysPastDue', { n: num(b.daysPastDue) })}</span>}
      </PageTop>
      {a.inDefault && a.status !== 'repaid' && (
        <div className="alert stack"><h3>{t('defaultTitle')}</h3><p>{t('defaultText')}</p>
          <div className="row"><a className="btn sm" href="https://wa.me/201000000000" target="_blank" rel="noreferrer">{t('talkToUs')}</a><a className="btn sm light" href="tel:+20200000000">{t('call')}</a></div></div>
      )}
      {a.accelerated && open && <div className="alertbox">{t('acceleratedNote', { ref: ltr(a.accelerated.byRef) })}</div>}

      <div className="grid2">
        <div className="stack">
          <div className="card stack">
            <h3>{t('timeline')}</h3>
            <Checks items={[
              { label: `${t('tl_signed')}${a.signature ? ` · ${dateTime(a.signature.at)}` : ''}`, state: a.signature ? 'done' : 'wait' },
              { label: a.paidOutAt ? t('tl_paidOut', { date: date(a.paidOutAt) }) : t('tl_released'), state: a.paidOutAt ? 'done' : a.status === 'paying_out' ? 'run' : a.status === 'cancelled' ? 'fail' : 'wait' },
              { label: a.model === 'advance' ? t('tl_dueOn', { date: date(b.effectiveDue) }) : `${t('tl_buyerPays')} · ${date(a.repayDate)}`, state: a.status === 'repaid' ? 'done' : a.status === 'overdue' ? 'fail' : open ? 'run' : 'wait' },
            ]} />
          </div>

          {b.lateInterestDays > 0 && (
            <div className="card stack">
              <h3>{t('lateTitle')}</h3>
              <p className="small">{t('lateLine', { rate: pct(b.lateRateMonthlyBps), days: num(b.lateInterestDays), date: date(b.lateSince!) })}</p>
              <div className="line"><span>{t('lateAccrued')}</span><b>{money(b.lateInterestAccrued)}</b></div>
              <div className="line"><span>{t('latePaid')}</span><b>{money(b.lateInterestPaid)}</b></div>
              <div className="line total"><span>{t('lateDue')}</span><b className="bad">{money(b.lateInterestOutstanding)}</b></div>
              <p className="small soft">{t('lateOrder')}</p>
            </div>
          )}

          {a.dilutions.length > 0 && (
            <div className="card stack">
              <h3>{t('dilTitle')}</h3>
              {a.dilutions.map((d) => (
                <div key={d.id} className="line"><span>{t('dilLine', { invoice: ltr(d.internalId ?? ''), reason: tk(`dil_${d.reason}`), amount: money(d.amount), date: date(d.dueDate) })}</span>
                  <span className={`pill ${d.status === 'repaid' || d.status === 'closed' ? 'p-green' : d.status === 'overdue' ? 'p-red' : 'p-amber'}`}>{tk(`ds_${d.status}`)}</span></div>
              ))}
            </div>
          )}

          <div className="card stack">
            <h3>{t('invoicesIncluded')}</h3>
            {a.invoices.map((i) => <div key={i.id} className="line"><span className="who"><b className="num">{i.internalId}</b><small>{i.counterparty} · {date(i.dueDate)}</small></span><b>{money(i.net)}</b></div>)}
            {a.registryFreezeRefs.length > 0 && <span className="small soft num" dir="ltr">FRA: {a.registryFreezeRefs.join(', ')}</span>}
          </div>

          <div className="card stack">
            <h3>{t('paymentsReceived')}</h3>
            {a.payments.length === 0 ? <span className="small soft">{t('noPayments')}</span> : a.payments.map((p) => (
              <div key={p.id} className="stack" style={{ gap: 4, borderBottom: '1px dashed var(--line)', paddingBottom: 8 }}>
                <div className="row between"><span>{date(p.at)} · <span className="num">{ltr(p.bankRef)}</span></span><b>{money(p.amount)}</b></div>
                <span className="small soft">{t('split')}: {(['dilution', 'lateInterest', 'fee', 'principal'] as const).filter((k) => p.split[k] > 0).map((k) => `${tk(`sp_${k}`)} ${money(p.split[k])}`).join(' · ')}</span>
              </div>
            ))}
          </div>

          {a.signature && (
            <div className="card stack">
              <h3>{t('signatureTitle')}</h3>
              <div className="line"><span>{t('provider')}</span><b>{a.signature.provider}</b></div>
              <div className="line"><span>{t('sigRef')}</span><b className="num">{ltr(a.signature.ref)}</b></div>
              <div className="line"><span>{t('signedAt')}</span><b>{dateTime(a.signature.at)} · {a.signature.signerName}</b></div>
              <div className="line"><span>{t('fingerprint')}</span><b className="num small" dir="ltr">{a.signature.agreementSha256.slice(0, 24)}…</b></div>
              {a.agreement && <details><summary className="small">{t('legalAgreement')}</summary><pre className="agreement" dir={a.signature.lang === 'ar' ? 'rtl' : 'ltr'}>{a.agreement[a.signature.lang as 'en' | 'ar']}</pre></details>}
            </div>
          )}
        </div>

        <div className="stack">
          {open && (
            <div className="card stack">
              {b.dueToday > 0 ? <><span className="soft">{t('dueTodayLabel')}</span><span className="big bad">{money(b.dueToday)}</span></>
                : <><span className="soft">{a.model === 'advance' ? t('youRepay') : t('toRepay')}</span><span className="big" style={{ color: 'var(--ink)' }}>{money(b.scheduledRepay - b.paid)}</span><span className="small">{date(b.effectiveDue)} · {t('daysLeft', { n: num(b.daysToDue) })}</span></>}
              {a.model === 'advance' && <div className="line"><span>{t('settleTodayLabel')}</span><b>{money(b.settleToday)}</b></div>}
              {a.model === 'advance' && <p className="small soft">{t('settleTodayHelp')}</p>}
              {a.model === 'factoring' && <p className="small soft">{t('remainingFactoring', { amount: money(b.principalOutstanding) })}</p>}
            </div>
          )}
          {open && (
            <div className="card stack">
              <h3>{t('howToRepay')}</h3>
              <p className="small">{t('howToRepayText', { ref: ltr(a.howToRepay.reference) })}</p>
              <div className="line"><span>{t('repayBank')}</span><b>{a.howToRepay.bank === 'Partner bank (to be signed)' ? t('partnerBankTbd') : a.howToRepay.bank}</b></div>
              <div className="line"><span>{t('repayIban')}</span><button className="btn link num" dir="ltr" onClick={() => copy(a.howToRepay.iban)}>{a.howToRepay.iban}</button></div>
              <div className="line"><span>{t('repayRef')}</span><button className="btn link num" onClick={() => copy(a.howToRepay.reference)}>{ltr(a.howToRepay.reference)}</button></div>
            </div>
          )}
          <div className="card stack">
            <h3>{t('termsTitle')}</h3>
            <div className="line"><span>{t('invoiceValue')}</span><b>{money(a.invoiceTotal)}</b></div>
            <div className="line"><span>{t('advanceRate')}</span><b>{pct(a.advanceRateBps)}</b></div>
            <div className="line"><span>{t('advanceAmt')}</span><b>{money(a.advance)}</b></div>
            {a.model === 'advance' ? <>
              <div className="line"><span>{t('feePer30')}</span><b>{pct(a.monthlyFeeBps)}</b></div>
              <div className="line"><span>{t('term')}</span><b>{num(a.termDays)} {t('days')}</b></div>
              <div className="line"><span>{t('fee')}</span><b>{money(a.fee)}</b></div>
              <div className="line"><span>{t('repayment')}</span><b>{money(b.scheduledRepay)}</b></div>
            </> : <>
              {a.grade && <div className="line"><span>{t('grade', { g: '' })}</span><b>{a.grade}</b></div>}
              <div className="line"><span>{t('annualRate')}</span><b>{pct(a.annualRateBps ?? 0)}</b></div>
              <div className="line"><span>{t('discount')}</span><b>{money(a.discount)}</b></div>
              <div className="line"><span>{t('fee')}</span><b>{money(a.fee)}</b></div>
            </>}
            <div className="line"><span>{t('payoutAmt')}</span><b>{money(a.payout)}</b></div>
            <div className="line"><span>{t('lateRate')}</span><b>{pct(a.balances.lateRateMonthlyBps)} / 30 {t('days')}</b></div>
          </div>
        </div>
      </div>
    </>
  );
}
