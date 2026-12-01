import { useState } from 'react';
import { Link, useLocation, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { api, type FactoringRequest } from '../../api';
import { useI18n, type TKey } from '../../i18n';
import { formatIban } from '../../lib';
import { useSession } from '../../session';
import { Checks, Loading, useErrorText, type CheckState } from '../../components/ui';
import { PageTop, useLoad } from './Layout';

const statusPill: Record<FactoringRequest['status'], string> = {
  offered: 'p-amber', accepted: 'p-blue', disbursed: 'p-green', settled: 'p-grey', declined: 'p-red', expired: 'p-grey', cancelled: 'p-grey',
};
const pct = (bps?: number) => (bps === undefined ? '–' : `${+(bps / 100).toFixed(2)}%`);

export function FinancingList() {
  const { t, money, date } = useI18n();
  const s = useSession();
  const errText = useErrorText();
  const list = useLoad(() => api.factoringList(s.sme!.id), [s.sme!.id]);
  if (list.loading && !list.data) return <Loading />;
  if (!list.data) return <div className="alertbox">{errText(list.error)}</div>;
  return (
    <>
      <PageTop title={t('finTitle')} sub={t('finSub')}>
        <Link to="/app/invoices" className="btn">{t('getOffer')}</Link>
      </PageTop>
      <div className="card">
        {list.data.length === 0 ? <div className="empty">{t('finEmpty')}</div> : (
          <div className="scroll">
            <table>
              <thead><tr><th>{t('colIssued')}</th><th>{t('colInvoice')}</th><th className="hide-s">{t('colCounterparty')}</th><th className="r">{t('advance')}</th><th className="r">{t('payout')}</th><th>{t('colStatus')}</th><th /></tr></thead>
              <tbody>
                {list.data.map((r) => (
                  <tr key={r.id}>
                    <td>{date(r.createdAt)}</td>
                    <td className="num">{r.invoices?.map((i) => i.internalId).join(', ')}<div className="small soft">{t(r.kind === 'factoring' ? 'factoring' : 'supplierFinance')}</div></td>
                    <td className="hide-s">{[...new Set(r.invoices?.map((i) => i.counterparty))].join(', ')}</td>
                    <td className="r">{money(r.advance)}</td>
                    <td className="r">{money(r.payout)}</td>
                    <td><span className={`pill ${statusPill[r.status]}`}>{t(`status_${r.status}` as TKey)}</span></td>
                    <td><Link className="btn sm ghost" to={`/app/financing/${r.id}`}>{t('viewOffer')}</Link></td>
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

export function FinancingDetail() {
  const { t, money, date, num } = useI18n();
  const { id } = useParams();
  const loc = useLocation() as { state?: { declined?: { invoiceId: string; reasons: string[] }[] } };
  const nav = useNavigate();
  const s = useSession();
  const errText = useErrorText();
  const { refreshOffers } = useOutletContext<{ refreshOffers: () => void }>();
  const req = useLoad(() => api.factoring(id!), [id]);
  const [phase, setPhase] = useState<'view' | 'running' | 'done'>('view');
  const [states, setStates] = useState<CheckState[]>(['wait', 'wait', 'wait', 'wait']);
  const [err, setErr] = useState<string>();

  if (req.loading && !req.data) return <Loading />;
  if (!req.data) return <div className="alertbox">{errText(req.error)}</div>;
  const r = req.data;
  const sme = s.sme!;
  const ibanTail = '⁦' + formatIban(sme.payoutIban ?? '').slice(-9) + '⁩';
  const totalFace = r.invoices?.reduce((a, i) => a + i.total, 0) ?? 0;
  const net = r.assessments?.reduce((a, x) => a + x.netAmount, 0) ?? 0;

  const accept = async () => {
    setPhase('running'); setErr(undefined);
    const mark = (i: number, st: CheckState) => setStates((x) => x.map((v, j) => (j === i ? st : v)));
    try {
      const p = api.accept(r.id);
      for (let i = 0; i < 4; i++) { mark(i, 'run'); await new Promise((res) => setTimeout(res, 800)); if (i < 3) mark(i, 'done'); }
      const done = await p;
      mark(3, 'done');
      req.setData(done);
      refreshOffers();
      setPhase('done');
    } catch (e) {
      setErr(errText(e)); setPhase('view'); setStates(['wait', 'wait', 'wait', 'wait']);
    }
  };

  return (
    <>
      <PageTop title={r.status === 'offered' ? t('offerTitle') : t(r.kind === 'factoring' ? 'factoring' : 'supplierFinance')}
        sub={t('offerFor', { n: num(r.invoices?.length ?? 0), amount: money(totalFace) })}>
        <button className="btn light" onClick={() => nav('/app/financing')}>{t('back')}</button>
      </PageTop>

      {loc.state?.declined && loc.state.declined.length > 0 && r.status === 'offered' && (
        <div className="alertbox warn">
          <b>{t('declinedTitle')}:</b> {loc.state.declined.map((d) => d.reasons[0]).join(' · ')}
        </div>
      )}

      <div className="grid2">
        <div className="stack">
          {r.assessments?.map((a) => {
            const inv = r.invoices?.find((i) => i.id === a.invoiceId);
            return (
              <div key={a.id} className="card stack">
                <div className="row between">
                  <div className="who"><b className="num">{inv?.internalId}</b><small>{inv?.counterparty} · {t('colDue')} {inv && date(inv.dueDate)}</small></div>
                  {a.grade && <span className={`pill ${a.grade === 'A' ? 'p-green' : a.grade === 'B' ? 'p-blue' : 'p-amber'}`}>{t('grade', { g: a.grade })}</span>}
                </div>
                <div className="kpis">
                  <div className="kpi"><span>{t('advanceRate')}</span><b className="num">{pct(a.advanceRateBps)}</b></div>
                  <div className="kpi"><span>{t('annualRate')}</span><b className="num">{pct(a.annualRateBps)}</b></div>
                  <div className="kpi"><span>{t('tenor')}</span><b className="num">{num(a.tenorDays)}</b></div>
                </div>
                <details>
                  <summary className="small" style={{ cursor: 'pointer', fontWeight: 600 }}>{t('whyGrade')}</summary>
                  <div className="stack small" style={{ marginTop: 10, gap: 6 }}>
                    <div className="line"><span>{t('buyerScore')} (65%)</span><b>{a.buyerScore ?? '–'}/100</b></div>
                    <div className="line"><span>{t('sellerScore')} (35%)</span><b>{a.sellerScore ?? '–'}/100</b></div>
                    {a.notes.map((n) => <span key={n} className="soft">• {n}</span>)}
                    <span className="soft">{a.engineVersion}</span>
                  </div>
                </details>
              </div>
            );
          })}
        </div>

        <div className="card stack">
          {phase === 'done' || r.status === 'disbursed' || r.status === 'settled' ? (
            <>
              <div className="alert ok">
                <span className="big">{money(r.payout)}</span>
                <b>{t('accDone', { amount: money(r.payout) })}</b>
                <span className="small">{t('accDoneSub', { ref: r.disbursementRef ?? '' })}</span>
              </div>
              <div className="small stack" style={{ gap: 4 }}>
                <span className="soft">{t('registryRefs')}: <code>{r.registryFreezeRefs.join(', ') || '–'}</code></span>
                <span className="soft">{t('contractRef')}: <code>{r.loanCoreRef}</code></span>
              </div>
              <Link to="/app" className="btn ghost">{t('navDashboard')}</Link>
            </>
          ) : phase === 'running' ? (
            <Checks items={[
              { label: t('accRun1'), state: states[0] }, { label: t('accRun2'), state: states[1] },
              { label: t('accRun3'), state: states[2] }, { label: t('accRun4', { iban: ibanTail }), state: states[3] },
            ]} />
          ) : (
            <>
              <div>
                <div className="line"><span>{t('colAmount')}</span><b>{money(net)}</b></div>
                <div className="line"><span>{t('advance')}</span><b>{money(r.advance)}</b></div>
                <div className="line"><span>{t('discount')}</span><b>{money(-r.discount)}</b></div>
                <div className="line"><span>{t('fee')}</span><b>{money(-r.fee)}</b></div>
                <div className="line total"><span><b>{t('payout')}</b></span><b className="good num">{money(r.payout)}</b></div>
                <div className="line" style={{ borderBottom: 0 }}><span className="soft small">{t('remainder')}</span><b className="soft">{money(net - r.advance)}</b></div>
              </div>
              {r.status === 'offered' ? (
                <>
                  <span className="pill p-amber" style={{ alignSelf: 'flex-start' }}>{t('offerValid', { time: date(r.offerExpiresAt, { hour: '2-digit', minute: '2-digit' }) })}</span>
                  <p className="soft small">{t('acceptNote')}</p>
                  {err && <div className="alertbox">{err}</div>}
                  <button className="btn lg" onClick={accept}>{t('acceptOffer')}</button>
                </>
              ) : <span className={`pill ${statusPill[r.status]}`}>{t(`status_${r.status}` as TKey)}</span>}
            </>
          )}
        </div>
      </div>
    </>
  );
}
