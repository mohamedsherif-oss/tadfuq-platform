import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api, type Advance, type Invoice, type Preview } from '../../api';
import { useI18n, ltr } from '../../i18n';
import { useSession } from '../../session';
import { Checks, CodeInput, Loading, Steps, useErrorText, useLoad } from '../../components/ui';
import { PageTop } from './Layout';

/** Choose invoices → pick the term → review → sign. Nothing is final until you sign. */
export function Finance() {
  const { t, money, date, num, pct, lang } = useI18n();
  const s = useSession();
  const errText = useErrorText();
  const loc = useLocation() as { state?: { invoiceIds?: string[] } };
  const inv = useLoad(() => api.invoices(), []);
  const [step, setStep] = useState(0);
  const [sel, setSel] = useState<string[]>(loc.state?.invoiceIds ?? []);
  const [pv, setPv] = useState<Preview>();
  const [term, setTerm] = useState<number>();
  const [attest, setAttest] = useState(false);
  const [quote, setQuote] = useState<Advance>();
  const [signed, setSigned] = useState<Advance>();
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);

  const eligible = (inv.data ?? []).filter((i) => i.direction === 'receivable' && i.eligible);
  const blocked = (inv.data ?? []).filter((i) => i.direction === 'receivable' && i.docType === 'I' && !i.eligible && !i.paidAt && !i.advance);

  useEffect(() => {
    if (!sel.length) { setPv(undefined); return; }
    let live = true;
    api.preview(sel).then((p) => { if (live) { setPv(p); if (p.recommended && !term) setTerm(p.recommended); } }).catch((e) => live && setErr(errText(e)));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel.join(',')]);

  if (inv.loading && !inv.data) return <Loading />;
  const model = pv?.model ?? s.me?.sme?.terms?.model ?? 'advance';
  const option = pv?.options?.find((o) => o.termDays === term);
  const restart = () => { setQuote(undefined); setStep(0); setAttest(false); inv.reload(); };

  const review = async () => {
    setBusy(true); setErr(undefined);
    try { setQuote(await api.quote({ invoiceIds: sel, termDays: model === 'advance' ? term : undefined, attest })); setStep(3); }
    catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };

  if (signed) return <Done a={signed} />;

  return (
    <>
      <PageTop title={t('financeInvoices')} />
      <Steps labels={[t('fs_choose'), t('fs_term'), t('fs_review'), t('fs_sign')]} current={step} />
      <div className="grid2">
        <div className="card stack lg">
          {step === 0 && (
            <>
              <div className="stack"><h2>{t('fs_choose')}</h2><p className="sub">{t('chooseSub', { amount: money(pv?.available ?? 0) })}</p></div>
              {eligible.length > 0 && <label className="check"><input type="checkbox" checked={sel.length === eligible.length} onChange={(e) => setSel(e.target.checked ? eligible.map((i) => i.id) : [])} />{t('selectAll')}</label>}
              <div className="scroll">
                <table>
                  <thead><tr><th style={{ width: 36 }} /><th>{t('colClient')}</th><th>{t('colInvoice')}</th><th>{t('colDue')}</th><th className="r">{t('colAmount')}</th></tr></thead>
                  <tbody>{eligible.map((i) => <Row key={i.id} i={i} on={sel.includes(i.id)} toggle={(on) => setSel(on ? [...sel, i.id] : sel.filter((x) => x !== i.id))} />)}</tbody>
                </table>
              </div>
              {blocked.length > 0 && <p className="small soft">{t('notListed', { n: num(blocked.length) })} <Link to="/app/invoices">{t('seeWhy')}</Link></p>}
            </>
          )}
          {step === 1 && pv && (
            model === 'advance' ? (
              <>
                <div className="stack"><h2>{t('fs_term')}</h2><p className="sub">{t('termSub', { date: date(pv.latestDue!) })}</p></div>
                <div className="terms">
                  {pv.options!.map((o) => (
                    <button key={o.termDays} className={`term${term === o.termDays ? ' on' : ''}`} onClick={() => setTerm(o.termDays)} aria-pressed={term === o.termDays}>
                      <b className="num">{num(o.termDays)} {t('days')}</b>
                      {pv.recommended === o.termDays && <span className="pill p-blue">■ {t('recommended')}</span>}
                      <span className="small">{t('fee')} {money(o.fee)}</span>
                      <span className="small soft">{t('youRepay')} {money(o.repay)} · {date(o.repayDate)}</span>
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <div className="stack"><h2>{t('fs_term')}</h2><p className="sub">{t('factoringTermSub')}</p></div>
                {pv.grades?.map((g) => {
                  const i = eligible.find((x) => x.id === g.invoiceId);
                  return <div key={g.invoiceId} className="line"><span className="who"><b className="num">{i?.internalId}</b><small>{i?.counterparty} · {i && date(i.dueDate)}</small></span>
                    <span className="row" style={{ gap: 6 }}><span className="pill p-blue">{t('grade', { g: g.grade })}</span><span className="small">{pct(g.advanceRateBps)} · {pct(g.annualRateBps)}</span></span></div>;
                })}
                {pv.grades?.some((g) => !g.eligible) && <div className="alertbox">{pv.grades.filter((g) => !g.eligible).flatMap((g) => g.reasons).join(' · ')}</div>}
              </>
            )
          )}
          {step === 2 && pv && (
            <>
              <div className="stack"><h2>{t('fs_review')}</h2><p className="sub">{t('reviewSub2')}</p></div>
              {eligible.filter((i) => sel.includes(i.id)).map((i) => <div key={i.id} className="line"><span className="who"><b className="num">{i.internalId}</b><small>{i.counterparty} · {date(i.dueDate)}</small></span><b>{money(i.net)}</b></div>)}
              <div className="panel stack" style={{ gap: 4 }}>
                <div className="line"><span>{t('advanceRate')}</span><b>{pct(model === 'advance' ? pv.advanceRateBps! : Math.round(pv.advance / pv.total * 10_000))}</b></div>
                <div className="line"><span>{t('youReceive')}</span><b className="good">{money(model === 'advance' ? pv.advance : pv.receive!)}</b></div>
                <div className="line"><span>{t('paidTo')}</span><b>{s.me?.sme?.payoutAccount?.bank} · {t('accountEnding', { last4: ltr(s.me?.sme?.payoutAccount?.ibanLast4 ?? '') })}</b></div>
                {model === 'advance' ? <>
                  <div className="line"><span>{t('fee')} ({pct(pv.monthlyFeeBps!)} / 30 {t('days')})</span><b>{money(option?.fee ?? 0)}</b></div>
                  <div className="line total"><span>{t('youRepay')}</span><b>{money(option?.repay ?? 0)} <span className="small soft">{t('repayBy', { date: date(option?.repayDate ?? '') })}</span></b></div>
                </> : <>
                  <div className="line"><span>{t('discount')}</span><b>{money(-(pv.discount ?? 0))}</b></div>
                  <div className="line"><span>{t('fee')}</span><b>{money(-(pv.fee ?? 0))}</b></div>
                  <div className="line"><span>{t('remainderLater')}</span><b className="soft">{money(pv.remainder ?? 0)}</b></div>
                </>}
              </div>
              <label className="check"><input type="checkbox" checked={attest} onChange={(e) => setAttest(e.target.checked)} />{t('attest')}</label>
            </>
          )}
          {step === 3 && quote && <Sign quote={quote} onSigned={setSigned} onRestart={restart} lang={lang} />}
          {err && <div className="alertbox">{err}</div>}
          {step < 3 && (
            <div className="row">
              {step > 0 && <button className="btn light" onClick={() => setStep(step - 1)}>{t('back')}</button>}
              {step < 2 && <button className="btn grow" disabled={!sel.length || !pv || pv.overLimit || (step === 1 && model === 'advance' && !term)} onClick={() => setStep(step + 1)}>{t('continue')}</button>}
              {step === 2 && <button className="btn grow" disabled={!attest || busy} onClick={review}>{busy ? t('loading') : t('continue')}</button>}
            </div>
          )}
        </div>
        <div className="card stack summary">
          <span className="soft">{t('youReceive')} {t('within48')}</span>
          <span className="big">{money(pv ? (model === 'advance' ? pv.advance : pv.receive ?? 0) : 0)}</span>
          <div className="line"><span>{t('total')}</span><b>{money(pv?.total ?? 0)}</b></div>
          {model === 'advance' && option && <><div className="line"><span>{t('fee')}</span><b>{money(option.fee)}</b></div><div className="line"><span>{t('youRepay')}</span><b>{money(option.repay)}</b></div><span className="small soft">{t('repayBy', { date: date(option.repayDate) })}</span></>}
          {pv?.overLimit && <div className="alertbox small">{t('overLimit')}</div>}
        </div>
      </div>
    </>
  );
}

function Row({ i, on, toggle }: { i: Invoice; on: boolean; toggle: (on: boolean) => void }) {
  const { money, date } = useI18n();
  return (
    <tr className={on ? 'sel' : ''} onClick={() => toggle(!on)} style={{ cursor: 'pointer' }}>
      <td><input type="checkbox" checked={on} onChange={(e) => toggle(e.target.checked)} onClick={(e) => e.stopPropagation()} aria-label={i.internalId} /></td>
      <td>{i.counterparty}</td><td className="num">{i.internalId}</td><td>{date(i.dueDate)}</td><td className="r">{money(i.net)}</td>
    </tr>
  );
}

function Sign({ quote, onSigned, onRestart, lang }: { quote: Advance; onSigned: (a: Advance) => void; onRestart: () => void; lang: 'en' | 'ar' }) {
  const { t } = useI18n();
  const s = useSession();
  const errText = useErrorText();
  const [read, setRead] = useState<'en' | 'ar'>(lang);
  const [code, setCode] = useState<{ devCode?: string; agreementSha256: string }>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [stale, setStale] = useState(false);
  const fail = (e: unknown) => { const code = (e as { code?: string }).code; if (code === 'review_again') setStale(true); setErr(errText(e)); };
  const held = async () => {
    setBusy(true); setErr(undefined);
    try { setCode(await api.signingCode(quote.id, read)); } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const sign = async (c: string) => {
    if (!code) return;
    setBusy(true); setErr(undefined);
    try { onSigned(await api.sign(quote.id, { code: c, lang: read, agreementSha256: code.agreementSha256 })); } catch (e) { fail(e); } finally { setBusy(false); }
  };
  return (
    <div className="stack lg">
      <div className="stack"><h2>{t('fs_sign')}</h2><p className="sub">{t('signSub')}</p></div>
      <div className="row"><span className="small soft">{t('agreementLang')}</span>
        <div className="seg">{(['ar', 'en'] as const).map((l) => <button key={l} className={read === l ? 'on' : ''} onClick={() => setRead(l)}>{l === 'ar' ? 'العربية' : 'English'}</button>)}</div></div>
      <pre className="agreement" dir={read === 'ar' ? 'rtl' : 'ltr'} lang={read}>{quote.agreement?.[read]}</pre>
      <span className="small soft num" dir="ltr">SHA-256 {quote.agreement?.sha256.slice(0, 32)}…</span>
      {stale ? <button className="btn lg" onClick={onRestart}>{t('fs_review')}</button> : !code ? (
        <HoldToSign onDone={held} disabled={busy} />
      ) : (
        <div className="stack">
          <b>{t('signingCode')}</b>
          <p className="small soft">{t('signingCodeSub', { mobile: ltr(s.me?.user.mobile ?? '') })}</p>
          {code.devCode && <div className="alertbox info">{t('codeDemo', { code: code.devCode })}</div>}
          <CodeInput onComplete={sign} disabled={busy} />
        </div>
      )}
      {err && <div className="alertbox">{err}</div>}
    </div>
  );
}

/** Press and hold until the button fills (about 1.5 seconds). */
export function HoldToSign({ onDone, disabled }: { onDone: () => void; disabled?: boolean }) {
  const { t } = useI18n();
  const [p, setP] = useState(0);
  const timer = useRef<number | undefined>(undefined);
  const start = () => {
    if (disabled) return;
    const t0 = Date.now();
    timer.current = window.setInterval(() => {
      const v = Math.min(1, (Date.now() - t0) / 1_500);
      setP(v);
      if (v >= 1) { window.clearInterval(timer.current); onDone(); }
    }, 30);
  };
  const stop = () => { window.clearInterval(timer.current); setP((v) => (v >= 1 ? v : 0)); };
  return (
    <div className="stack" style={{ gap: 6 }}>
      <button className="hold" disabled={disabled} onPointerDown={start} onPointerUp={stop} onPointerLeave={stop}
        onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) start(); }} onKeyUp={stop} style={{ ['--p' as string]: p }}>
        <span>{t('holdToSign')}</span>
      </button>
      <span className="small soft" style={{ textAlign: 'center' }}>{t('holdHelp')}</span>
    </div>
  );
}

function Done({ a }: { a: Advance }) {
  const { t, money } = useI18n();
  return (
    <>
      <PageTop title={t('doneTitle')} sub={t('doneSub', { ref: ltr(a.ref) })} />
      <div className="card stack lg" style={{ maxWidth: 640 }}>
        <span className="big">{money(a.payout)}</span>
        <Checks items={[
          { label: t('tl_signed'), state: 'done' }, { label: t('tl_released'), state: 'run' }, { label: t('tl_cash'), state: 'wait' },
          { label: a.model === 'advance' ? `${t('tl_repay')} · ${a.repayDate}` : t('tl_buyerPays'), state: 'wait' },
        ]} />
        <div className="row"><Link className="btn" to={`/app/advances/${a.id}`}>{t('viewAdvance')}</Link><Link className="btn light" to="/app">{t('backHome')}</Link></div>
      </div>
    </>
  );
}
