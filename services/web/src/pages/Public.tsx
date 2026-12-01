import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useI18n } from '../i18n';
import { useSession } from '../session';
import { DemoRibbon, LangToggle, Logo, useErrorText } from '../components/ui';

export function PublicShell({ children, minimal }: { children: ReactNode; minimal?: boolean }) {
  const { t } = useI18n();
  const s = useSession();
  return (
    <div className="public">
      <DemoRibbon />
      <header className="topbar">
        <Logo />
        <nav>
          <LangToggle />
          {!minimal && !s.token && <Link className="btn sm ghost" to="/login">{t('signIn')}</Link>}
          {!minimal && !s.token && <Link className="btn sm" to="/register">{t('getStarted')}</Link>}
          {s.token && <button className="btn sm light" onClick={s.signOut}>{t('signOut')}</button>}
        </nav>
      </header>
      {children}
    </div>
  );
}

export function Landing() {
  const { t, money } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const errText = useErrorText();
  const [err, setErr] = useState<string>();

  const demo = async () => {
    try { await s.enterDemo(); nav('/app'); } catch (e) { setErr(errText(e)); }
  };

  const check = <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#137a46" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5" /></svg>;
  return (
    <PublicShell>
      <section className="hero">
        <div className="hero-in">
          <div>
            <h1>{t('heroTitle')}</h1>
            <p className="sub">{t('heroSub')}</p>
            <div className="row" style={{ marginTop: 26 }}>
              <Link to="/register" className="btn lg">{t('heroCta')}</Link>
              <button className="btn lg ghost" onClick={demo}>{t('heroDemo')}</button>
            </div>
            {err && <div className="alertbox" style={{ marginTop: 12 }}>{err}</div>}
            <p className="note">{t('heroNote')}</p>
          </div>
          <div className="hero-card" aria-hidden="true">
            <MiniForecast />
          </div>
        </div>
      </section>

      <section className="section">
        <div className="section-in">
          <h2 style={{ fontSize: 28 }}>{t('howTitle')}</h2>
          <div className="steps3">
            {(['1', '2', '3'] as const).map((n) => (
              <div className="step3" key={n}>
                <span className="n">{n}</span>
                <h3>{t(`how${n}Title`)}</h3>
                <p className="soft">{t(`how${n}Text`)}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section alt">
        <div className="section-in">
          <div className="grid2" style={{ gridTemplateColumns: 'minmax(0,1.2fr) minmax(0,1fr)', gap: 40 }}>
            <div className="stack lg">
              <h2 style={{ fontSize: 28 }}>{t('featTitle')}</h2>
              <div className="feats">
                {(['feat1', 'feat2', 'feat3', 'feat4'] as const).map((k) => <div className="feat" key={k}>{check}<span>{t(k)}</span></div>)}
              </div>
            </div>
            <div className="card stack">
              <h3>{t('exampleTitle')}</h3>
              <p className="soft small">{t('exampleText')}</p>
              <div>
                <div className="line"><span>{t('exAdvance')}</span><b>{money(85_000)}</b></div>
                <div className="line"><span>{t('exDiscount')}</span><b>{money(-4_192)}</b></div>
                <div className="line"><span>{t('exFee')}</span><b>{money(-425)}</b></div>
                <div className="line total"><span><b>{t('exYouGet')}</b></span><b className="good num">{money(80_383)}</b></div>
              </div>
              <p className="soft small">{t('exRest')}</p>
            </div>
          </div>
        </div>
      </section>

      <footer className="foot">{t('footer')}</footer>
    </PublicShell>
  );
}

/** Illustration for the hero: a stylised forecast with a shortfall. */
function MiniForecast() {
  const { t, money } = useI18n();
  const pts = [62, 60, 64, 58, 55, 48, 40, 30, 22, 18, 24, 34, 46, 58, 66, 70, 64, 52, 44, 50, 60, 72, 80, 84];
  const x = (i: number) => 10 + i * (380 / (pts.length - 1));
  const y = (v: number) => 170 - v * 1.8;
  const line = pts.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v)}`).join('');
  const band = `${pts.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v + 10)}`).join('')}${[...pts].reverse().map((v, j) => `L${x(pts.length - 1 - j)},${y(v - 10)}`).join('')}Z`;
  return (
    <div className="stack">
      <div className="row between">
        <b>{t('dashTitle')}</b>
        <span className="pill p-red">{t('legendGap')}</span>
      </div>
      <svg viewBox="0 0 400 180" style={{ width: '100%', direction: 'ltr' }}>
        <rect x={x(6)} y="0" width={x(12) - x(6)} height="175" fill="#fdecea" />
        <path d={band} fill="#d6e4f5" />
        <line x1="10" x2="390" y1={y(36)} y2={y(36)} stroke="#c8362b" strokeDasharray="6 5" />
        <path d={line} fill="none" stroke="#1F5FA8" strokeWidth="3" />
      </svg>
      <div className="alertbox small" style={{ color: 'var(--ink)' }}>
        <b style={{ color: 'var(--red)' }}>{t('legendGap')}: {money(260_000)}</b> · INV-2026-101 → {money(355_000)}
      </div>
    </div>
  );
}
