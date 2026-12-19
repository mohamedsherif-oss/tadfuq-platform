import { useApi, useLoad } from '../shared/api';
import { useI18n } from '../shared/i18n';
import { Badge, Button, Card, ErrorBanner, MoneyP, Notice, Page, Stat, Table, useAction } from '../shared/ui';
import { useStaff } from './BackofficeApp';

interface Line { id: string; name: string; status: string; limitPiastres: number; advanceRateBps: number; costBps: number; maturesOn: string;
  metrics: { drawnPiastres: number; borrowingBasePiastres: number; availablePiastres: number; par30Bps: number; leverageX100: number }; breaches: string[] }
interface Group { key: string; outstandingPiastres: number; shareBps: number }
interface Portfolio { outstandingPiastres: number; leverageX100: number; maxLeverage: number; par30Bps: number; byBuyerGroup: Group[]; bySector: Group[]; byGrade: Group[] }

export function FundingPage() {
  const { t, pct, num } = useI18n();
  const { can } = useStaff();
  const api = useApi();
  const act = useAction();
  const lines = useLoad((a) => a.get<Line[]>('/funding/lines'));
  const pf = useLoad((a) => a.get<Portfolio>('/funding/portfolio'));
  const groups = (title: string, rows?: Group[]) => (
    <Card title={title}>
      <Table rows={rows} rowKey={(g) => g.key} columns={[
        { header: t('bo.name'), render: (g) => g.key },
        { header: t('bo.outstanding'), align: 'end', render: (g) => <MoneyP p={g.outstandingPiastres} /> },
        { header: t('bo.share'), align: 'end', render: (g) => pct(g.shareBps) },
      ]} />
    </Card>
  );
  return (
    <Page title={t('bo.funding')} actions={can('funding.manage') && (
      <Button variant="secondary" busy={act.busy} onClick={() => act.run(async () => { await api.post('/funding/lines/check'); await lines.reload(); }, t('bo.checked'))}>{t('bo.runCheck')}</Button>
    )}>
      <ErrorBanner error={lines.error ?? pf.error ?? act.error} />
      <Notice text={act.notice} />
      {pf.data && (
        <div className="stats">
          <Stat label={t('bo.outstanding')} value={<MoneyP p={pf.data.outstandingPiastres} />} />
          <Stat label={t('bank.leverage')} value={`${num(pf.data.leverageX100 / 100, 2)}x`} hint={t('bo.maxLev', { n: pf.data.maxLeverage })} />
          <Stat label="PAR30" value={pct(pf.data.par30Bps)} tone={pf.data.par30Bps > 500 ? 'bad' : 'good'} />
        </div>
      )}
      <Card title={t('bo.lines')}>
        <Table rows={lines.data} rowKey={(l) => l.id} columns={[
          { header: t('bo.name'), render: (l) => l.name },
          { header: t('bank.limit'), align: 'end', render: (l) => <MoneyP p={l.limitPiastres} /> },
          { header: t('bank.drawn'), align: 'end', render: (l) => <MoneyP p={l.metrics.drawnPiastres} /> },
          { header: t('bank.available'), align: 'end', render: (l) => <MoneyP p={l.metrics.availablePiastres} /> },
          { header: 'PAR30', align: 'end', render: (l) => pct(l.metrics.par30Bps) },
          { header: t('common.status'), render: (l) => <><Badge code={l.status} />{!!l.breaches.length && <small className="muted"> {l.breaches.join('; ')}</small>}</> },
        ]} />
      </Card>
      <div className="grid2">
        {groups(t('bo.byGroup'), pf.data?.byBuyerGroup)}
        {groups(t('bo.bySector'), pf.data?.bySector)}
      </div>
    </Page>
  );
}
