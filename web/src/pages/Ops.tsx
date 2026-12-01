import { useCallback, useEffect, useState } from 'react';
import { api, type AuditEntry, type FactoringRequest, type RequestItem } from '../api';
import { clean, Dialog, GradePill, StatusPill, Steps, useStepper, useToast } from '../components/ui';
import { useI18n } from '../i18n';
import { useData } from '../store';

type Detail = FactoringRequest & { audit: AuditEntry[] };

const ref = (id: string) => `TFQ-${id.slice(0, 6).toUpperCase()}`;

export function Ops({ selectedId, view }: { selectedId?: string; view: 'queue' | 'decisions' }) {
  const { t, money, dateTime } = useI18n();
  const { refresh: refreshPortal } = useData();
  const [list, setList] = useState<FactoringRequest[]>();
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try { setList(await api.opsQueue()); } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const pending = (list ?? []).filter((r) => r.status === 'accepted');
  const decided = (list ?? []).filter((r) => ['disbursed', 'settled', 'declined'].includes(r.status));
  const shown = view === 'queue' ? pending : decided;
  const current = selectedId ?? shown[0]?.id;

  useEffect(() => {
    if (!current) { setDetail(undefined); return; }
    api.opsRequest(current).then(setDetail).catch((e) => setError((e as Error).message));
  }, [current, list]);

  const afterDecision = async () => { await load(); void refreshPortal(); };

  return (
    <section className="stack" style={{ gap: 20 }}>
      <div>
        <h1>{view === 'queue' ? t('opsTitle') : t('decisionsTitle')}</h1>
        <p className="sub">{view === 'queue' ? t('opsSub') : t('analystShort')}</p>
      </div>
      {error && <p className="banner">{t('errorPrefix')} {error}</p>}
      <div className="opsgrid">
        <div className="queue">
          {list && shown.length === 0 && <p className="note card">{view === 'queue' ? t('queueEmpty') : '—'}</p>}
          {shown.map((r) => (
            <a key={r.id} className="qitem" href={`#/ops/${r.id}`} aria-current={r.id === current} style={{ textDecoration: 'none' }}>
              <span className="row between"><b className="mono" style={{ fontSize: 13 }}>{ref(r.id)}</b><StatusPill status={r.status} /></span>
              <span>{clean(r.sme?.legalName)}</span>
              <span className="num">{money(r.advance)}</span>
              <span className="note">{(r.items ?? []).map((i) => clean(i.counterparty)).join(' · ')}</span>
              <span className="note">{r.acceptedAt && dateTime(r.acceptedAt)}</span>
            </a>
          ))}
        </div>
        {detail && <RequestDetail key={detail.id + detail.status} detail={detail} onDecided={afterDecision} />}
      </div>
    </section>
  );
}

function RequestDetail({ detail, onDecided }: { detail: Detail; onDecided: () => Promise<void> }) {
  const { t, money, dateTime } = useI18n();
  const toast = useToast();
  const stepper = useStepper();
  const [dialog, setDialog] = useState<'approve' | 'decline'>();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<FactoringRequest>();
  const items = detail.items ?? [];
  const sme = detail.sme;
  const engine = items[0]?.assessment?.engineVersion;
  const months = items[0]?.assessment?.inputs.seller?.monthsOnEta;
  const waiting = detail.status === 'accepted';

  const approve = async () => {
    setError(undefined);
    try {
      await stepper.run(3, async () => { setResult(await api.approve(detail.id, note || undefined)); }, 750);
      toast(t('approvedToast', { amt: money(detail.payout, { decimals: true }), who: clean(sme?.legalName) }));
    } catch (e) { setError((e as Error).message); }
  };
  const decline = async () => {
    setError(undefined);
    try {
      await api.reject(detail.id, note);
      toast(t('declinedToast'));
      setDialog(undefined);
      await onDecided();
    } catch (e) { setError((e as Error).message); }
  };
  const closeDialog = () => {
    const finished = stepper.done >= 3;
    setDialog(undefined); stepper.reset(); setNote('');
    if (finished) void onDecided();
  };

  const checks = [
    { ok: sme?.kycStatus === 'verified', label: t('chkKyc') },
    { ok: items.length > 0, label: t('chkEta') },
    { ok: detail.registryFreezeRefs.length === items.length || detail.status === 'settled', label: t('chkRegistry'), detail: detail.registryFreezeRefs.join('\n') },
    { ok: items.every((i) => i.assessment?.eligible), label: t('chkLimit') },
    { ok: Boolean(engine), label: t('chkPolicy', { v: engine ?? '' }) },
  ];

  return (
    <div className="stack">
      <div className="card">
        <div className="row between">
          <div>
            <span className="note mono">{t('reqFrom', { ref: ref(detail.id) })}</span>
            <h2>{clean(sme?.legalName)}</h2>
            <span className="note">{t('taxNo', { n: sme?.taxRegistrationNo ?? '' })}{months !== undefined && ` · ${t('monthsOnEta', { n: months })}`}{sme?.iscoreScore && ` · ${t('iscore', { n: sme.iscoreScore })}`}</span>
          </div>
          <StatusPill status={detail.status} />
        </div>
        <div className="kpis" style={{ marginTop: 14 }}>
          <div className="kpi"><span>{t('dealTotals')}</span><b className="num">{money(detail.advance)}</b></div>
          <div className="kpi"><span>{t('colCost')}</span><b className="num">{money(detail.discount + detail.fee, { decimals: true })}</b></div>
          <div className="kpi"><span>{t('payoutToSme')}</span><b className="num good">{money(detail.payout, { decimals: true })}</b></div>
        </div>
        {detail.acceptedBy && <p className="note" style={{ margin: '12px 0 0' }}>{t('acceptedBy', { who: detail.acceptedBy, time: detail.acceptedAt ? dateTime(detail.acceptedAt) : '' })}</p>}
        {detail.decidedBy && <p className="note" style={{ margin: '4px 0 0' }}>{t('decidedBy', { who: detail.decidedBy })}{detail.decisionNote && ` · “${detail.decisionNote}”`}</p>}
        {waiting && (
          <div className="row" style={{ marginTop: 14 }}>
            <button className="btn green" type="button" onClick={() => setDialog('approve')}>{t('approve')}</button>
            <button className="btn danger" type="button" onClick={() => setDialog('decline')}>{t('decline')}</button>
            <span className="note">{t('makerChecker')}</span>
          </div>
        )}
      </div>

      <div className="grid2" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0, 320px)' }}>
        <div className="stack">
          <h3>{t('invoicesTitle')}</h3>
          {items.map((i) => <ItemCard key={i.invoiceId} item={i} />)}
        </div>
        <div className="stack">
          <div className="card">
            <h3 style={{ marginBottom: 10 }}>{t('checksTitle')}</h3>
            <ul className="checks">
              {checks.map((c) => (
                <li key={c.label}><span className={`ok ${c.ok ? '' : 'no'}`}>{c.ok ? '✓' : '!'}</span><span>{c.label}{c.detail && <small className="mono" style={{ display: 'block', color: 'var(--soft)', whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{c.detail}</small>}</span></li>
              ))}
            </ul>
          </div>
          <div className="card">
            <h3 style={{ marginBottom: 6 }}>{t('auditTitle')}</h3>
            <ul className="audit">
              {detail.audit.slice().reverse().map((e, k) => (
                <li key={k}><span className="note">{dateTime(e.at)}</span><span><code>{e.action}</code><br /><span className="note mono">{e.actor}</span></span></li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      {dialog === 'approve' && (
        <Dialog title={t('approve')} onClose={closeDialog}>
          <h2>{t('approve')}</h2>
          <div>
            <span className="note">{t('payoutToSme')}</span>
            <div className="big">{money(detail.payout, { decimals: true })}</div>
            <span className="note">{clean(sme?.legalName)} · {items.map((i) => i.internalId).join(', ')}</span>
          </div>
          {stepper.done < 0 ? (
            <>
              <label className="note" htmlFor="note">{t('noteLabel')}</label>
              <textarea id="note" value={note} placeholder={t('notePlaceholder')} onChange={(e) => setNote(e.target.value)} />
              {error && <p className="banner">{t('errorPrefix')} {error}</p>}
              <div className="row">
                <button className="btn green" type="button" onClick={approve}>{t('approve')}</button>
                <button className="btn ghost" type="button" onClick={closeDialog}>{t('notNow')}</button>
              </div>
            </>
          ) : (
            <>
              <Steps done={stepper.done} steps={[
                { label: t('stepBook'), detail: result?.loanCoreRef },
                { label: t('stepPayout'), detail: result?.disbursementRef },
                { label: t('stepRegistryKept'), detail: result?.registryFreezeRefs.join('\n') },
              ]} />
              {stepper.done >= 3 && (
                <div className="row">
                  <a className="btn" href="#/cash" onClick={closeDialog}>{t('viewSme')}</a>
                  <button className="btn ghost" type="button" onClick={closeDialog}>{t('close')}</button>
                </div>
              )}
            </>
          )}
        </Dialog>
      )}

      {dialog === 'decline' && (
        <Dialog title={t('decline')} onClose={closeDialog}>
          <h2>{t('decline')} · {ref(detail.id)}</h2>
          <label className="note" htmlFor="reason">{t('declineReason')}</label>
          <textarea id="reason" value={note} placeholder={t('declinePlaceholder')} onChange={(e) => setNote(e.target.value)} />
          {error && <p className="banner">{t('errorPrefix')} {error}</p>}
          <div className="row">
            <button className="btn danger" type="button" disabled={note.trim().length < 3} onClick={decline}>{t('confirmDecline')}</button>
            <button className="btn ghost" type="button" onClick={closeDialog}>{t('notNow')}</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function ItemCard({ item }: { item: RequestItem }) {
  const { t, money, date, reason } = useI18n();
  const a = item.assessment;
  if (!a) return null;
  const b = a.inputs.buyer, s = a.inputs.seller;
  const bar = (label: string, v?: number) => (
    <div className="score"><span>{label}</span><span className="bar"><i style={{ width: `${v ?? 0}%` }} /></span><b className="num">{v ?? '—'}</b></div>
  );
  return (
    <div className="card">
      <div className="row between">
        <div className="who"><b>{item.internalId} · {clean(item.counterparty)}</b><small>{t('netAfterNotes', { amt: money(a.netAmount) })} · {t('colDue')} {date(item.dueDate)} · {t('tenor', { d: a.tenorDays })}</small></div>
        <GradePill grade={a.grade} eligible={a.eligible} />
      </div>
      <div className="stack" style={{ gap: 6, margin: '12px 0' }}>
        {bar(t('combined'), a.inputs.combinedScore)}
        {bar(t('buyerScore'), a.buyerScore)}
        {bar(t('sellerScore'), a.sellerScore)}
      </div>
      <div className="facts">
        {b?.onTimeRatio !== undefined && <span>{t('onTime', { p: Math.round(b.onTimeRatio * 100) })}</span>}
        {b?.avgDaysLate !== undefined && <span>{t('avgLate', { d: Math.round(b.avgDaysLate) })}</span>}
        {b && <span>{t('paidSamples', { n: b.samples })}</span>}
        <span>{b?.iscoreBand ? t('bureauBand', { b: b.iscoreBand }) : t('noBand')}</span>
        {s && <span>{t('monthsOnEta', { n: s.monthsOnEta })}</span>}
        <span>{t('advance', { p: (a.advanceRateBps ?? 0) / 100 })}: {money(a.advance)}</span>
        <span>{t('rate', { r: (a.annualRateBps ?? 0) / 100 })}</span>
        <span>{t('fee')}: {money(a.fee)}</span>
      </div>
      {[...a.reasons, ...a.notes].map((r) => <p key={r} className="note" style={{ margin: '8px 0 0' }}>• {reason(r)}</p>)}
    </div>
  );
}
