import { useI18n } from './i18n';

export interface DailyPoint { date: string; p10: number; p50: number; p90: number }

/**
 * Cash forecast: the likely balance (p50) with the range it should stay within (p10–p90)
 * and the SME's safety buffer. Time runs left to right in both languages, as in Egyptian
 * finance practice; labels follow the page language.
 */
export function ForecastChart({ daily, buffer, height = 220 }: { daily: DailyPoint[]; buffer?: number; height?: number }) {
  const { t, money, date } = useI18n();
  if (!daily.length) return <p className="empty">{t('cash.noForecast')}</p>;
  const W = 720; const H = height; const pad = { l: 64, r: 12, t: 12, b: 28 };
  const values = daily.flatMap((d) => [d.p10, d.p90]).concat(buffer ?? []);
  const min = Math.min(0, ...values); const max = Math.max(...values, 1);
  const x = (i: number) => pad.l + (i / Math.max(1, daily.length - 1)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - (v - min) / (max - min || 1)) * (H - pad.t - pad.b);
  const line = (k: 'p10' | 'p50' | 'p90') => daily.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d[k]).toFixed(1)}`).join(' ');
  const band = `${line('p90')} ${daily.map((_, i) => `L${x(daily.length - 1 - i).toFixed(1)},${y(daily[daily.length - 1 - i].p10).toFixed(1)}`).join(' ')} Z`;
  const ticks = [min, (min + max) / 2, max];
  const lowest = daily.reduce((m, d) => (d.p50 < m.p50 ? d : m), daily[0]);
  return (
    <figure className="chart" dir="ltr">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('cash.chartLabel', { date: date(lowest.date), amount: money(lowest.p50) })}>
        {ticks.map((v, i) => (
          <g key={i}>
            <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} className="grid" />
            <text x={pad.l - 6} y={y(v) + 4} textAnchor="end" className="axis">{money(v / 1000, { currency: false })}k</text>
          </g>
        ))}
        {min < 0 && <line x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} className="zero" />}
        <path d={band} className="band" />
        <path d={line('p50')} className="p50" />
        {buffer !== undefined && <line x1={pad.l} x2={W - pad.r} y1={y(buffer)} y2={y(buffer)} className="buffer" />}
        {[0, Math.floor(daily.length / 2), daily.length - 1].map((i) => (
          <text key={i} x={x(i)} y={H - 8} textAnchor={i === 0 ? 'start' : i === daily.length - 1 ? 'end' : 'middle'} className="axis">{date(daily[i].date)}</text>
        ))}
      </svg>
      <figcaption className="legend" dir="auto">
        <span><i className="sw p50" />{t('cash.likely')}</span>
        <span><i className="sw band" />{t('cash.range')}</span>
        {buffer !== undefined && <span><i className="sw buffer" />{t('cash.buffer')}</span>}
      </figcaption>
    </figure>
  );
}
