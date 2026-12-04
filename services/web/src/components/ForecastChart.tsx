import { useEffect, useRef, useState } from 'react';
import type { Forecast } from '../api';
import { useI18n } from '../i18n';

/** 90-day cash forecast: likely range band, likely line, safety level and shortfalls. Time runs left to right in both languages. */
export function ForecastChart({ data, buffer }: { data: Forecast; buffer: number }) {
  const { money, date } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(800);
  const [hover, setHover] = useState<number>();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(320, e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const h = ref.current?.clientHeight ?? 340;
  const pad = { l: 64, r: 16, t: 16, b: 30 };
  const days = data.daily;
  if (!days.length) return <div ref={ref} className="fig" />;

  const vals = days.flatMap((d) => [d.p10, d.p90]).concat([buffer, 0]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const span = hi - lo || 1;
  lo -= span * 0.08; hi += span * 0.08;
  const x = (i: number) => pad.l + (i / (days.length - 1)) * (w - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * (h - pad.t - pad.b);
  const path = (k: 'p10' | 'p50' | 'p90') => days.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d[k]).toFixed(1)}`).join('');
  const band = `${path('p90')}${[...days].reverse().map((d, j) => `L${x(days.length - 1 - j).toFixed(1)},${y(d.p10).toFixed(1)}`).join('')}Z`;

  // y ticks: 4 round steps
  const step = niceStep((hi - lo) / 4);
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
  // x ticks: about every 2 weeks
  const every = w < 520 ? 30 : 15;
  const xt = days.map((d, i) => ({ d, i })).filter(({ i }) => i % every === 0);
  const idx = (iso: string) => Math.max(0, days.findIndex((d) => d.date >= iso));

  const hv = hover !== undefined ? days[hover] : undefined;
  return (
    <div ref={ref} className="fig" onMouseLeave={() => setHover(undefined)}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        const i = Math.round(((e.clientX - r.left - pad.l) / (w - pad.l - pad.r)) * (days.length - 1));
        setHover(i >= 0 && i < days.length ? i : undefined);
      }}>
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label="Cash forecast for the next 90 days">
        {data.gaps.map((g) => (
          <rect key={g.start} x={x(idx(g.start))} y={pad.t} width={Math.max(2, x(idx(g.end)) - x(idx(g.start)))} height={h - pad.t - pad.b} fill="#fdecea" />
        ))}
        {ticks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={w - pad.r} y1={y(v)} y2={y(v)} stroke={v === 0 ? '#b8c2d6' : '#eef1f6'} />
            <text x={pad.l - 8} y={y(v) + 4} textAnchor="end">{compact(v)}</text>
          </g>
        ))}
        {xt.map(({ d, i }) => <text key={d.date} x={x(i)} y={h - 8} textAnchor="middle">{date(d.date, { year: undefined })}</text>)}
        <path d={band} fill="#d6e4f5" />
        <line x1={pad.l} x2={w - pad.r} y1={y(buffer)} y2={y(buffer)} stroke="#c8362b" strokeDasharray="6 5" strokeWidth={1.5} />
        <path d={path('p50')} fill="none" stroke="#1F5FA8" strokeWidth={2.5} />
        {days.map((d, i) => d.p50 < buffer ? <circle key={d.date} cx={x(i)} cy={y(d.p50)} r={1.8} fill="#c8362b" /> : null)}
        {hv && hover !== undefined && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={h - pad.b} stroke="#14213D" strokeOpacity={0.25} />
            <circle cx={x(hover)} cy={y(hv.p50)} r={5} fill="#1F5FA8" stroke="#fff" strokeWidth={2} />
          </g>
        )}
      </svg>
      {hv && hover !== undefined && (
        <div style={{ position: 'absolute', top: 8, left: Math.min(Math.max(x(hover) - 90, 0), w - 190), width: 180, background: '#14213D', color: '#fff', borderRadius: 10, padding: '8px 10px', fontSize: 12.5, pointerEvents: 'none' }}>
          <b>{date(hv.date)}</b><br />
          {money(hv.p50)}<br />
          <span style={{ color: '#a6b0c6' }}>{money(hv.p10, { compact: true })} – {money(hv.p90, { compact: true })}</span>
        </div>
      )}
    </div>
  );
}

function niceStep(raw: number) {
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
}
function compact(v: number) {
  const a = Math.abs(v);
  const s = a >= 1e6 ? `${+(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `${Math.round(a / 1e3)}k` : String(a);
  return v < 0 ? `−${s}` : s;
}
