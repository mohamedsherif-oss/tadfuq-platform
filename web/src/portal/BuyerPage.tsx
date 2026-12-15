import { useState } from 'react';
import { useParams } from 'react-router';
import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Badge, Button, Card, DateText, ErrorBanner, MoneyP, Notice, Page, SigningCode, Table, useAction } from '../shared/ui';
import { useMe } from './PortalApp';

interface Line { requestId: string; reference: string; supplier?: string; invoiceId: string; invoiceNumber?: string; amountPiastres: number; issuedAt: string; dueDate: string }
interface Worklist {
  buyer: string; status: string;
  toConfirm: (Line & { answer?: string; offerExpiresAt: string })[];
  toPay: (Line & { status: string; paidAt?: string; payTo: { bank: string; iban: string; name: string }; quote: string })[];
}

/** Buyer Portal: register (e-signed terms), confirm or dispute invoices, and see what to pay to Tadfuq and how. */
export function BuyerPage() {
  const { buyerId = '' } = useParams();
  const { me } = useMe();
  const membership = me.buyers.find((b) => b.counterpartyId === buyerId);
  const can = (p: string) => membership?.permissions?.includes(p) ?? false;
  const { t, lang } = useI18n();
  const api = useApi();
  const act = useAction();
  const w = useLoad((a) => a.get<Worklist>(`/buyer/${buyerId}/worklist`), [buyerId]);
  const [terms, setTerms] = useState<{ sessionId: string; terms: { undertakings: string[]; undertakingsAr?: string[] } }>();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const answer = (l: Line, a: 'confirmed' | 'disputed') => act.run(async () => {
    await api.post(`/buyer/${buyerId}/invoices/${l.invoiceId}/answer`, { requestId: l.requestId, answer: a, note: notes[l.invoiceId] || undefined }); await w.reload();
  }, t(a === 'confirmed' ? 'buyer.confirmedMsg' : 'buyer.disputedMsg'));
  const termLines = (x: typeof terms) => (!x ? [] : lang === 'ar' && x.terms.undertakingsAr ? x.terms.undertakingsAr : x.terms.undertakings);
  return (
    <Page title={w.data?.buyer ?? t('area.buyer')} subtitle={t('buyer.subtitle')} actions={w.data && <Badge code={w.data.status} />}>
      <ErrorBanner error={w.error ?? act.error} />
      <Notice text={act.notice} />
      {w.data && ['invited', 'not_registered'].includes(w.data.status) && can('buyer.sign_terms') && (
        <Card title={t('buyer.register')}>
          <p className="muted">{t('buyer.registerHelp')}</p>
          {!terms ? <Button busy={act.busy} onClick={() => act.run(async () => setTerms(await api.post(`/buyer/${buyerId}/terms/start`)))}>{t('buyer.readTerms')}</Button> : (
            <>
              <ol className="terms-list">{termLines(terms).map((x, i) => <li key={i}>{x}</li>)}</ol>
              <SigningCode busy={act.busy} onSubmit={(code) => act.run(async () => {
                await api.post(`/buyer/${buyerId}/terms/sign`, { sessionId: terms.sessionId, code }); setTerms(undefined); await w.reload();
              }, t('buyer.signed'))} />
            </>
          )}
        </Card>
      )}
      {w.data?.status === 'pending_verification' && <div className="banner info">{t('buyer.pending')}</div>}
      <Card title={t('buyer.toConfirm')}>
        <Table rows={w.data?.toConfirm} rowKey={(l) => `${l.requestId}:${l.invoiceId}`} empty={t('buyer.nothingToConfirm')} columns={[
          { header: t('inv.supplier'), render: (l) => l.supplier },
          { header: t('inv.number'), render: (l) => <span dir="ltr">{l.invoiceNumber}</span> },
          { header: t('inv.due'), render: (l) => <DateText iso={l.dueDate} /> },
          { header: t('inv.amount'), align: 'end', render: (l) => <MoneyP p={l.amountPiastres} /> },
          { header: '', render: (l) => (l.answer ? <Badge code={l.answer} /> : can('buyer.confirm') && (
            <span className="actions">
              <Button variant="secondary" busy={act.busy} onClick={() => answer(l, 'confirmed')}>{t('common.confirm')}</Button>
              <input aria-label={t('buyer.disputeWhy')} placeholder={t('buyer.disputeWhy')} value={notes[l.invoiceId] ?? ''} onChange={(e) => setNotes({ ...notes, [l.invoiceId]: e.target.value })} />
              <Button variant="danger" disabled={!notes[l.invoiceId]} busy={act.busy} onClick={() => answer(l, 'disputed')}>{t('buyer.dispute')}</Button>
            </span>
          )) },
        ]} />
        <p className="muted small">{t('buyer.honest')}</p>
      </Card>
      <Card title={t('buyer.toPay')}>
        {w.data?.toPay[0] && (
          <div className="banner info">
            {t('buyer.payTo')} <strong>{w.data.toPay[0].payTo.name}</strong> · {w.data.toPay[0].payTo.bank} · <span dir="ltr">{w.data.toPay[0].payTo.iban}</span>
          </div>
        )}
        <Table rows={w.data?.toPay} rowKey={(l) => `${l.requestId}:${l.invoiceId}`} empty={t('buyer.nothingToPay')} columns={[
          { header: t('inv.supplier'), render: (l) => l.supplier },
          { header: t('inv.number'), render: (l) => <span dir="ltr">{l.invoiceNumber}</span> },
          { header: t('inv.due'), render: (l) => <DateText iso={l.dueDate} /> },
          { header: t('inv.amount'), align: 'end', render: (l) => <MoneyP p={l.amountPiastres} /> },
          { header: t('buyer.quote'), render: (l) => <code dir="ltr">{l.quote}</code> },
          { header: t('common.status'), render: (l) => <Badge code={l.status} /> },
        ]} />
      </Card>
    </Page>
  );
}
