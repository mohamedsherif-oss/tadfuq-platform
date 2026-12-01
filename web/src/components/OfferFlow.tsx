import { useEffect, useState } from 'react';
import { api, ApiError, type Assessment, type FactoringRequest } from '../api';
import { useI18n } from '../i18n';
import { useData } from '../store';
import { clean, Dialog, GradePill, Steps, useStepper, useToast } from './ui';

type Phase =
  | { kind: 'loading' }
  | { kind: 'offer'; offer?: FactoringRequest; eligible: Assessment[]; declined: { invoiceId: string; reasons: string[] }[] }
  | { kind: 'accepting'; offer: FactoringRequest }
  | { kind: 'error'; message: string };

/** Offer → accept and sign → FRA registry freeze → sent to Tadfuq for approval. */
export function OfferFlow({ invoiceIds, onClose }: { invoiceIds: string[]; onClose: () => void }) {
  const i18n = useI18n();
  const { t, money, reason } = i18n;
  const { data, refresh } = useData();
  const toast = useToast();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const stepper = useStepper();
  const invoices = data?.invoices ?? [];
  const inv = (id: string) => invoices.find((i) => i.id === id);

  useEffect(() => {
    if (!data) return;
    api.offer(data.sme.id, invoiceIds)
      .then((r) => setPhase({ kind: 'offer', offer: r.offer, eligible: r.assessments.filter((a) => a.eligible), declined: r.declined }))
      .catch((e) => setPhase({ kind: 'error', message: (e as Error).message }));
    // Run once per opening: every offer is a stored, audited credit decision.
  }, []);

  const accept = async (offer: FactoringRequest) => {
    setPhase({ kind: 'accepting', offer });
    try {
      await stepper.run(3, async () => { await api.accept(offer.id); });
      toast(t('acceptedToast'));
      void refresh();
    } catch (e) {
      setPhase({ kind: 'error', message: e instanceof ApiError ? e.message : String(e) });
    }
  };

  if (phase.kind === 'loading') return <Dialog title={t('offerTitle')} onClose={onClose}><h2>{t('offerTitle')}</h2><p className="note">{t('checking')}</p></Dialog>;
  if (phase.kind === 'error') {
    return (
      <Dialog title={t('offerTitle')} onClose={onClose}>
        <h2>{t('offerTitle')}</h2>
        <p className="banner">{t('errorPrefix')} {phase.message}</p>
        <div className="row"><button className="btn ghost" type="button" onClick={onClose}>{t('close')}</button></div>
      </Dialog>
    );
  }

  if (phase.kind === 'accepting') {
    const finished = stepper.done >= 3;
    return (
      <Dialog title={t('processing')} onClose={onClose}>
        <h2>{t('processing')}</h2>
        <Steps done={stepper.done} steps={[
          { label: t('stepIdentity') },
          { label: t('stepRegistry') },
          { label: t('stepSubmitted') },
        ]} />
        <p className="note" style={{ margin: 0 }}>{t('submittedNote')}</p>
        {finished && (
          <div className="row">
            <a className="btn" href={`#/ops/${phase.offer.id}`} onClick={onClose}>{t('openOps')}</a>
            <a className="btn ghost" href="#/financing" onClick={onClose}>{t('seeFinancing')}</a>
          </div>
        )}
      </Dialog>
    );
  }

  const { offer, eligible, declined } = phase;
  const cost = offer ? offer.discount + offer.fee : 0;
  return (
    <Dialog title={t('offerTitle')} onClose={onClose}>
      <h2>{t('offerTitle')}</h2>
      {offer ? <p className="note" style={{ margin: 0 }}>{t('offerSub')}</p> : <p className="banner">{t('noneEligible')}</p>}
      {eligible.map((a) => {
        const i = inv(a.invoiceId);
        return (
          <div className="card tight" key={a.id}>
            <div className="row between"><b>{i?.internalId} · {clean(i?.counterparty)}</b><GradePill grade={a.grade} /></div>
            <div className="line"><span>{t('invoiceValue')}</span><b>{money(a.netAmount)}</b></div>
            <div className="line"><span>{t('advance', { p: (a.advanceRateBps ?? 0) / 100 })}</span><b>{money(a.advance)}</b></div>
            <div className="line"><span>{t('discountLine', { r: (a.annualRateBps ?? 0) / 100, d: a.tenorDays })}</span><b>− {money(a.discount, { decimals: true })}</b></div>
            <div className="line"><span>{t('fee')}</span><b>− {money(a.fee)}</b></div>
            <div className="line"><span>{t('reserveBack')}</span><b>{money(a.netAmount - a.advance)}</b></div>
          </div>
        );
      })}
      {declined.length > 0 && (
        <div className="card tight">
          <b>{t('declinedTitle')}</b>
          {declined.map((d) => (
            <div key={d.invoiceId} className="line" style={{ flexDirection: 'column', gap: 2 }}>
              <span>{inv(d.invoiceId)?.internalId} · {clean(inv(d.invoiceId)?.counterparty)}</span>
              {d.reasons.map((r) => <span key={r} className="why">{reason(r)}</span>)}
            </div>
          ))}
        </div>
      )}
      {offer && (
        <>
          <div>
            <span className="note">{t('youReceive')}</span>
            <div className="big">{money(offer.payout, { decimals: true })}</div>
            <span className="note">{t('totalCost', { amt: money(cost, { decimals: true }) })}</span>
          </div>
          <div className="row">
            <button className="btn" type="button" onClick={() => accept(offer)}>{t('acceptSign')}</button>
            <button className="btn ghost" type="button" onClick={onClose}>{t('notNow')}</button>
          </div>
        </>
      )}
      {!offer && <div className="row"><button className="btn ghost" type="button" onClick={onClose}>{t('close')}</button></div>}
    </Dialog>
  );
}
