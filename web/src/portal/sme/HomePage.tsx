import { Link } from 'react-router';
import { useLoad } from '../../shared/api';
import { ForecastChart, type DailyPoint } from '../../shared/chart';
import { useI18n } from '../../shared/i18n';
import { Badge, Card, ErrorBanner, Loading, Page, Stat } from '../../shared/ui';
import { useSme } from '../PortalApp';

interface Facility { status: string; limit?: number; used: number; available?: number; grade?: string; reviewDueOn?: string }
interface Overview {
  settings?: { minBuffer: number };
  latest?: { createdAt: string; daily: DailyPoint[]; gaps: { start: string; shortfall: number; probability: number }[]; summary: { financeable: number; staleBalance: boolean } };
  alerts: { gapStart: string; shortfall: number; probability: number }[];
}
interface Advance { id: string; status: string; position: { totalDue: number } }

export function HomePage() {
  const { smeId, name } = useSme();
  const { t, money, date, num } = useI18n();
  const data = useLoad(async (api) => {
    const [facility, cash, advances] = await Promise.all([
      api.get<Facility>(`/smes/${smeId}/facility`),
      api.get<Overview>(`/smes/${smeId}/cashflow`).catch(() => undefined),
      api.get<Advance[]>(`/smes/${smeId}/advances`).catch(() => [] as Advance[]),
    ]);
    return { facility, cash, advances };
  }, [smeId]);
  if (data.error) return <ErrorBanner error={data.error} />;
  if (!data.data) return <Loading />;
  const { facility, cash, advances } = data.data;
  const owed = advances.filter((a) => ['disbursed', 'defaulted'].includes(a.status)).reduce((s, a) => s + a.position.totalDue, 0);
  const gap = cash?.latest?.gaps[0];
  return (
    <Page title={name} subtitle={t('home.subtitle')}>
      <div className="stats">
        <Stat label={t('home.available')} value={money(facility.available)} hint={<><Badge code={facility.status} /> {facility.limit !== undefined && t('home.ofLimit', { limit: money(facility.limit) })}</>} />
        <Stat label={t('home.owed')} value={money(owed)} hint={t('home.advancesOpen', { n: num(advances.filter((a) => a.status === 'disbursed').length) })} />
        <Stat label={t('home.nextGap')} tone={gap ? 'warn' : 'good'} value={gap ? date(gap.start) : t('home.noGap')}
          hint={gap ? t('home.gapHint', { amount: money(gap.shortfall), pct: num(gap.probability * 100) }) : undefined} />
        <Stat label={t('home.financeable')} value={money(cash?.latest?.summary.financeable ?? 0)} hint={<Link to={`/sme/${smeId}/invoices`}>{t('home.getOffer')}</Link>} />
      </div>
      <Card title={t('home.cashTitle')} actions={<Link className="btn ghost" to={`/sme/${smeId}/cashflow`}>{t('home.openCash')}</Link>}>
        {cash?.latest ? (
          <>
            {cash.latest.summary.staleBalance && <div className="banner warn">{t('cash.stale')}</div>}
            <ForecastChart daily={cash.latest.daily} buffer={cash.settings?.minBuffer} />
            <p className="muted">{t('home.forecastAt', { when: date(cash.latest.createdAt) })}</p>
          </>
        ) : <p className="empty">{t('home.noForecast')} <Link to={`/sme/${smeId}/cashflow`}>{t('home.setUpCash')}</Link></p>}
      </Card>
      {facility.reviewDueOn && <p className="muted">{t('home.reviewDue', { date: date(facility.reviewDueOn) })}</p>}
    </Page>
  );
}
