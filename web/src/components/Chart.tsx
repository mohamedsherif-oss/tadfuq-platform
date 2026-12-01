import { useEffect, useRef, useState } from 'react';
import type { Forecast } from '../api';
import { useI18n } from '../i18n';

/** 90-day forecast: P10–P90 band, expected (P50) line, safety buffer and the gaps below it. */
export function ForecastChart({ forecast, buffer }: { forecast: Forecast; buffer: number }) {
  const { t, moneyShort, date, lang } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { w: W, h: H } = size;
  const days = forecast.daily;
  const n = days.length - 1;
  let content = null;
  if (W > 0 && n > 0) {
    const p10 = days.map((d) => d.p10), p50 = days.map((d) => d.p50), p90 = days.map((d) => d.p90);
    const m = { l: W < 520 ? 76 : 92, r: 14, t: 16, b: 30 };
    const lo = Math.min(...p10, 0) - 40_000, hi = Math.max(...p90, buffer) + 40_000;
    const x = (i: number) => m.l + (i / n) * (W - m.l - m.r);
    const y = (v: number) => m.t + ((hi - v) / (hi - lo)) * (H - m.t - m.b);
    const step = niceStep((hi - lo) / (W < 520 ? 4 : 6));
    const ticks: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
    const months = days.map((d, i) => ({ d, i })).filter(({ d, i }) => i >= 8 && d.date.endsWith('-01'));
    const path = (a: number[]) => a.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join('');
    const band = path(p90) + p10.slice().reverse().map((v, j) => `L${x(n - j).toFixed(1)} ${y(v).toFixed(1)}`).join('') + 'Z';
    const idx = (iso: string) => days.findIndex((d) => d.date === iso);
    const minI = p50.indexOf(Math.min(...p50)), mv = p50[minI];
    const ax = x(minI), ay = y(mv), right = ax > W * 0.6;
    const monthFmt = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(lang === 'ar' ? 'ar-EG' : 'en-GB', { month: 'short', timeZone: 'UTC' });

    content = (
      <>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={m.l} x2={W - m.r} y1={y(v)} y2={y(v)} stroke="var(--line)" />
            <text x={m.l - 8} y={y(v) + 4} textAnchor="end">{moneyShort(v)}</text>
          </g>
        ))}
        {forecast.gaps.map((g) => {
          const s = idx(g.start), e = idx(g.end);
          return <rect key={g.start} x={x(s)} y={y(buffer)} width={Math.max(2, x(Math.min(n, e + 1)) - x(s))} height={y(lo) - y(buffer)} fill="var(--redbg)" />;
        })}
        <path d={band} fill="var(--band)" opacity={0.75} />
        <line x1={m.l} x2={W - m.r} y1={y(buffer)} y2={y(buffer)} stroke="var(--red)" strokeDasharray="5 4" strokeWidth={1.5} />
        <line x1={m.l} x2={W - m.r} y1={y(0)} y2={y(0)} stroke="var(--soft)" strokeWidth={1} />
        <path d={path(p50)} fill="none" stroke="var(--blue)" strokeWidth={2.5} strokeLinejoin="round" />
        {months.map(({ d, i }) => <text key={d.date} x={x(i)} y={H - 8} textAnchor="middle">{monthFmt(d.date)}</text>)}
        <text x={x(0)} y={H - 8}>{t('today')}</text>
        {mv < buffer && (
          <>
            <circle cx={ax} cy={ay} r={5} fill="var(--red)" />
            <text x={ax + (right ? -10 : 10)} y={ay + 18} textAnchor={right ? 'end' : 'start'} style={{ fill: 'var(--red)', fontWeight: 600 }}>
              {t('lowestAt', { amt: moneyShort(mv), date: date(days[minI].date) })}
            </text>
          </>
        )}
      </>
    );
  }

  return (
    <div className="fig" ref={box}>
      <svg role="img" aria-label={t('next90')}>{content}</svg>
    </div>
  );
}

function niceStep(raw: number) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}
