import { useState } from 'react';
import { useParams } from 'react-router';
import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Badge, Button, Card, DateText, ErrorBanner, Field, Modal, MoneyP, Notice, Page, Stat, Table, useAction } from '../shared/ui';
import { useMe } from './PortalApp';

interface Metrics { limitPiastres: number; drawnPiastres: number; borrowingBasePiastres: number; availablePiastres: number; par30Bps: number; largestBuyerShareBps: number; leverageX100: number; advances: number }
interface Line { id: string; name: string; status: string; holdReason?: string; startsOn: string; maturesOn: string; costBps: number; advanceRateBps: number;
  covenants: { maxPar30Bps: number; maxSingleBuyerShareBps: number; maxLeverage: number }; metrics: Metrics; breaches: string[] }
interface Check { id: string; checkedOn: string; breaches: string[]; metrics: Metrics }

/** Partner Bank Portal: the bank's own lines, their covenant tests and the invoice-level loan tape. */
export function BankPage() {
  const { bankId = '' } = useParams();
  const { me } = useMe();
  const bank = me.banks.find((b) => b.bankId === bankId);
  const admin = bank?.roles.includes('bank_admin');
  const { t, pct, num } = useI18n();
  const api = useApi();
  const act = useAction();
  const lines = useLoad((a) => a.get<Line[]>(`/bank/${bankId}/lines`), [bankId]);
  const [checks, setChecks] = useState<{ line: Line; rows?: Check[] }>();
  const [reason, setReason] = useState('');
  return (
    <Page title={bank?.name ?? t('area.bank')} subtitle={t('bank.subtitle')}>
      <ErrorBanner error={lines.error ?? act.error} />
      <Notice text={act.notice} />
      {lines.data?.map((l) => (
        <Card key={l.id} title={l.name} actions={<Badge code={l.status} />}>
          <div className="stats">
            <Stat label={t('bank.limit')} value={<MoneyP p={l.metrics.limitPiastres} />} hint={<><DateText iso={l.startsOn} /> – <DateText iso={l.maturesOn} /></>} />
            <Stat label={t('bank.drawn')} value={<MoneyP p={l.metrics.drawnPiastres} />} hint={t('bank.advances', { n: num(l.metrics.advances) })} />
            <Stat label={t('bank.base')} value={<MoneyP p={l.metrics.borrowingBasePiastres} />} hint={t('bank.rate', { pct: pct(l.advanceRateBps) })} />
            <Stat label={t('bank.available')} value={<MoneyP p={l.metrics.availablePiastres} />} />
          </div>
          <Table rows={[
            { k: 'PAR30', v: pct(l.metrics.par30Bps), max: pct(l.covenants.maxPar30Bps) },
            { k: t('bank.largestBuyer'), v: pct(l.metrics.largestBuyerShareBps), max: pct(l.covenants.maxSingleBuyerShareBps) },
            { k: t('bank.leverage'), v: `${num(l.metrics.leverageX100 / 100, 2)}x`, max: `${l.covenants.maxLeverage}x` },
          ]} rowKey={(r) => r.k} columns={[
            { header: t('bank.covenant'), render: (r) => r.k },
            { header: t('bank.actual'), align: 'end', render: (r) => r.v },
            { header: t('bank.max'), align: 'end', render: (r) => r.max },
          ]} />
          {!!l.breaches.length && <div className="banner bad"><ul>{l.breaches.map((b, i) => <li key={i}>{b}</li>)}</ul></div>}
          {l.holdReason && <p className="muted">{t('bank.holdReason', { reason: l.holdReason })}</p>}
          <div className="actions">
            <Button variant="secondary" busy={act.busy} onClick={() => act.run(() => api.download(`/bank/${bankId}/lines/${l.id}/tape.csv`, `tadfuq-loan-tape-${l.id.slice(0, 8)}.csv`))}>{t('bank.tape')}</Button>
            <Button variant="ghost" onClick={async () => { setChecks({ line: l }); setChecks({ line: l, rows: await api.get<Check[]>(`/bank/${bankId}/lines/${l.id}/checks`) }); }}>{t('bank.checks')}</Button>
            {admin && (l.status === 'held_by_bank'
              ? <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post(`/bank/${bankId}/lines/${l.id}/hold`, { hold: false }); await lines.reload(); }, t('bank.released'))}>{t('bank.release')}</Button>
              : (
                <span className="row">
                  <Field label={t('bank.holdWhy')}>{(id) => <input id={id} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
                  <Button variant="danger" disabled={reason.length < 3} busy={act.busy} onClick={() => act.run(async () => { await api.post(`/bank/${bankId}/lines/${l.id}/hold`, { hold: true, reason }); setReason(''); await lines.reload(); }, t('bank.held'))}>{t('bank.hold')}</Button>
                </span>
              ))}
          </div>
        </Card>
      ))}
      <Modal open={!!checks} title={t('bank.checks')} onClose={() => setChecks(undefined)}>
        <Table rows={checks?.rows} rowKey={(c) => c.id} columns={[
          { header: t('common.date'), render: (c) => <DateText iso={c.checkedOn} /> },
          { header: 'PAR30', align: 'end', render: (c) => pct(c.metrics.par30Bps) },
          { header: t('bank.drawn'), align: 'end', render: (c) => <MoneyP p={c.metrics.drawnPiastres} /> },
          { header: t('common.status'), render: (c) => (c.breaches.length ? <span title={c.breaches.join('; ')}><Badge code="covenant_breach" /></span> : <Badge code="ok" />) },
        ]} />
      </Modal>
    </Page>
  );
}
