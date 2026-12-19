import { useMemo, useState } from 'react';
import { ApiError, useApi, useLoad } from '../../shared/api';
import { useI18n } from '../../shared/i18n';
import { addDaysIso, Badge, Button, Card, DateText, ErrorBanner, Field, Modal, Money, Notice, Page, SigningCode, Table, Tabs, todayIso, useAction } from '../../shared/ui';
import { useSme } from '../PortalApp';

interface Invoice { id: string; internalId?: string; etaUuid: string; direction: 'receivable' | 'payable'; docType: string; issuedAt: string; dueDate: string; total: number; counterparty?: string; paidAt?: string; etaStatus: string }
interface Request { id: string; reference: string; status: string; invoiceIds: string[]; advance: number; discount: number; fee: number; payout: number; collectionRoute: string; offerExpiresAt: string }
interface OfferResult { offer?: Request; declined: { invoiceId: string; reasons: string[] }[]; assessments: { invoiceId: string; grade: string; advanceRateBps: number; annualRateBps: number; tenorDays: number; advance: number }[] }
interface SignStart { sessionId: string; documentHash: string; terms: Record<string, unknown> }

const LIVE = ['offered', 'accepted', 'in_batch', 'disbursed', 'defaulted'];

export function InvoicesPage() {
  const { smeId, can } = useSme();
  const { t, label, pct } = useI18n();
  const api = useApi();
  const [dir, setDir] = useState<'receivable' | 'payable'>('receivable');
  const [selected, setSelected] = useState(new Set<string>());
  const [route, setRoute] = useState('undisclosed');
  const [offer, setOffer] = useState<OfferResult>();
  const [signing, setSigning] = useState<SignStart>();
  const act = useAction();
  const data = useLoad(async (a) => {
    const [invoices, advances] = await Promise.all([
      a.get<Invoice[]>(`/smes/${smeId}/invoices?direction=${dir}`),
      a.get<Request[]>(`/smes/${smeId}/advances`).catch(() => [] as Request[]),
    ]);
    return { invoices: invoices.filter((i) => i.docType === 'I').sort((x, y) => y.issuedAt.localeCompare(x.issuedAt)), financed: new Set(advances.filter((r) => LIVE.includes(r.status)).flatMap((r) => r.invoiceIds)) };
  }, [smeId, dir]);
  const financeable = (i: Invoice) => i.direction === 'receivable' && !i.paidAt && !data.data?.financed.has(i.id) && i.etaStatus === 'Valid' && i.dueDate >= todayIso();
  const total = useMemo(() => data.data?.invoices.filter((i) => selected.has(i.id)).reduce((s, i) => s + i.total, 0) ?? 0, [selected, data.data]);
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const name = (id: string) => data.data?.invoices.find((i) => i.id === id)?.internalId ?? id.slice(0, 8);

  const getOffer = () => act.run(async () => {
    try {
      setOffer(await api.post<OfferResult>(`/smes/${smeId}/factoring/offers`, { invoiceIds: [...selected], route }));
    } catch (e) {
      if (e instanceof ApiError && e.status === 422 && (e.body as OfferResult)?.declined) setOffer(e.body as OfferResult); else throw e;
    }
  });

  return (
    <Page title={t('inv.title')} actions={can('invoices.sync') && (
      <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => {
        await api.post(`/smes/${smeId}/invoices/sync`, { from: addDaysIso(todayIso(), -90), to: todayIso() });
        await data.reload();
      }, t('inv.synced'))}>{t('inv.sync')}</Button>
    )}>
      <Tabs tabs={[{ key: 'receivable', label: t('inv.receivable') }, { key: 'payable', label: t('inv.payable') }]} value={dir} onChange={(d) => { setDir(d); setSelected(new Set()); }} />
      <ErrorBanner error={data.error ?? act.error} />
      <Notice text={act.notice} />
      {dir === 'receivable' && can('financing.quote') && (
        <Card className="sticky">
          <div className="row">
            <span>{t('inv.selected', { n: selected.size })} · <Money egp={total} /></span>
            <Field label={t('inv.route')}>
              {(id) => (
                <select id={id} value={route} onChange={(e) => setRoute(e.target.value)}>
                  {['undisclosed', 'notified', 'buyer_direct'].map((r) => <option key={r} value={r}>{label(`route_${r}`)}</option>)}
                </select>
              )}
            </Field>
            <Button disabled={!selected.size} busy={act.busy} onClick={getOffer}>{t('inv.getOffer')}</Button>
          </div>
          <small className="muted">{t(`inv.routeHelp_${route}` as 'inv.routeHelp_undisclosed')}</small>
        </Card>
      )}
      <Table rows={data.data?.invoices} rowKey={(i) => i.id}
        selectable={dir === 'receivable' && can('financing.quote') ? { selected, onToggle: toggle, canSelect: financeable } : undefined}
        columns={[
          { header: t('inv.number'), render: (i) => <span dir="ltr">{i.internalId ?? i.etaUuid.slice(0, 12)}</span> },
          { header: dir === 'receivable' ? t('inv.buyer') : t('inv.supplier'), render: (i) => i.counterparty },
          { header: t('inv.issued'), render: (i) => <DateText iso={i.issuedAt} /> },
          { header: t('inv.due'), render: (i) => <DateText iso={i.dueDate} /> },
          { header: t('inv.amount'), align: 'end', render: (i) => <Money egp={i.total} /> },
          { header: t('common.status'), render: (i) => <Badge code={i.paidAt ? 'paid' : data.data?.financed.has(i.id) ? 'financed' : i.dueDate < todayIso() ? 'overdue' : 'open'} /> },
        ]} />

      <Modal open={!!offer} title={t('offer.title')} onClose={() => { setOffer(undefined); setSigning(undefined); }}>
        {offer?.offer ? (
          <>
            <dl className="terms">
              <dt>{t('offer.reference')}</dt><dd dir="ltr">{offer.offer.reference}</dd>
              <dt>{t('inv.route')}</dt><dd>{label(`route_${offer.offer.collectionRoute}`)}</dd>
              <dt>{t('offer.advance')}</dt><dd><Money egp={offer.offer.advance} /></dd>
              <dt>{t('offer.discount')}</dt><dd><Money egp={offer.offer.discount} /></dd>
              <dt>{t('offer.fee')}</dt><dd><Money egp={offer.offer.fee} /></dd>
              <dt><strong>{t('offer.payout')}</strong></dt><dd><strong><Money egp={offer.offer.payout} /></strong></dd>
              <dt>{t('offer.expires')}</dt><dd><DateText iso={offer.offer.offerExpiresAt} /></dd>
            </dl>
            <Table rows={offer.assessments} rowKey={(a) => a.invoiceId} columns={[
              { header: t('inv.number'), render: (a) => name(a.invoiceId) },
              { header: t('offer.grade'), render: (a) => a.grade },
              { header: t('offer.rate'), render: (a) => pct(a.advanceRateBps) },
              { header: t('offer.price'), render: (a) => pct(a.annualRateBps) },
              { header: t('offer.days'), render: (a) => a.tenorDays },
            ]} />
            {offer.offer.collectionRoute === 'buyer_direct' && <div className="banner info">{t('offer.waitBuyer')}</div>}
            {offer.offer.status === 'accepted' ? <Notice text={t('offer.signed')} /> : can('financing.sign') ? (
              !signing ? (
                <Button busy={act.busy} onClick={() => act.run(async () => setSigning(await api.post<SignStart>(`/factoring/${offer.offer!.id}/sign/start`)))}>{t('offer.sign')}</Button>
              ) : (
                <>
                  <p className="muted">{t('offer.signExplain')}</p>
                  <p className="muted small" dir="ltr">SHA-256 {signing.documentHash}</p>
                  <SigningCode busy={act.busy} onSubmit={(code) => act.run(async () => {
                    const r = await api.post<Request>(`/factoring/${offer.offer!.id}/accept`, { sessionId: signing.sessionId, code }, true);
                    setOffer({ ...offer, offer: { ...offer.offer!, status: r.status } }); setSigning(undefined); setSelected(new Set());
                    await data.reload();
                  }, t('offer.signed'))} />
                </>
              )
            ) : <p className="muted">{t('offer.needSignatory')}</p>}
          </>
        ) : null}
        {!!offer?.declined.length && (
          <div className="banner warn">
            <strong>{t('offer.declined')}</strong>
            <ul>{offer.declined.map((d) => <li key={d.invoiceId}>{name(d.invoiceId)}: {d.reasons.join('; ')}</li>)}</ul>
          </div>
        )}
        <ErrorBanner error={act.error} />
        <Notice text={act.notice} />
      </Modal>
      <p className="muted small">{t('inv.footnote')}</p>
    </Page>
  );
}
