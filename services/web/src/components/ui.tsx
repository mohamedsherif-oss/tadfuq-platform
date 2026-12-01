import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '../api';
import { useI18n } from '../i18n';

export function Logo({ light, to = '/' }: { light?: boolean; to?: string }) {
  const { t } = useI18n();
  return (
    <Link to={to} className="brand" style={light ? { color: '#fff' } : undefined}>
      <svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><rect width="30" height="30" rx="8" fill="#1F5FA8" /><path d="M5 19c4-8 8-8 10-3s6 5 10-3" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" /></svg>
      {t('brand')}
    </Link>
  );
}

export function LangToggle({ light }: { light?: boolean }) {
  const { t, lang, setLang } = useI18n();
  return (
    <button type="button" className="btn sm light" style={light ? { background: '#1b2a4c', color: '#e9eef8' } : undefined}
      onClick={() => setLang(lang === 'en' ? 'ar' : 'en')} lang={lang === 'en' ? 'ar' : 'en'}>
      {t('langSwitch')}
    </button>
  );
}

export function DemoRibbon() {
  const { t } = useI18n();
  return <div className="demo-ribbon">{t('demoBadge')}</div>;
}

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label>{label}</label>
      {children}
      {error ? <span className="err">{error}</span> : hint ? <span className="hint">{hint}</span> : null}
    </div>
  );
}

export function Steps({ labels, current, onPick, done }: { labels: string[]; current: number; onPick?: (i: number) => void; done?: boolean[] }) {
  return (
    <ol className="stepper" aria-label="Progress">
      {labels.map((l, i) => {
        const isDone = done ? done[i] : i < current;
        return (
          <li key={l} className={`${isDone ? 'done' : ''}${i === current ? ' on' : ''}`} aria-current={i === current ? 'step' : undefined}>
            {onPick ? <button type="button" className="step-btn" onClick={() => onPick(i)}><i />{l}</button> : <><i />{l}</>}
          </li>
        );
      })}
    </ol>
  );
}

export function Spinner() { return <span className="spinner" role="status" aria-label="Loading" />; }
export function Loading() { return <div className="center"><Spinner /></div>; }

export type CheckState = 'wait' | 'run' | 'done' | 'fail';
export function Checks({ items }: { items: { label: string; state: CheckState; note?: string }[] }) {
  return (
    <ul className="checks">
      {items.map((c) => (
        <li key={c.label} className={c.state}>
          <span className="s" aria-hidden="true">{c.state === 'done' ? '✓' : c.state === 'fail' ? '!' : ''}</span>
          {c.label}
          {c.note && <em>{c.note}</em>}
        </li>
      ))}
    </ul>
  );
}

/** Turns an API or network error into a message in the current language. */
export function useErrorText() {
  const { t, tk, lang } = useI18n();
  return (e: unknown): string => {
    if (e instanceof ApiError) {
      if (e.code === 'network') return t('errNetwork');
      for (const prefix of ['err_', 'pw_']) {
        const k = `${prefix}${e.code}`;
        const v = tk(k);
        if (v !== k.split('_').slice(1).join(' ')) return v;
      }
      if (e.code === 'review_again') return t('reviewAgain');
      return lang === 'ar' ? `${t('errGeneric')} (${e.message})` : e.message;
    }
    return t('errGeneric');
  };
}

/** Loads data for a page; `reload` re-runs it. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(fn, deps);
  const reload = useCallback(async () => {
    setLoading(true);
    try { setData(await run()); setError(undefined); } catch (e) { setError(e); } finally { setLoading(false); }
  }, [run]);
  useEffect(() => { void reload(); }, [reload]);
  return { data, error, loading, reload, setData };
}

/** Six boxes for a one-time code; calls onComplete when all are filled. */
export function CodeInput({ onComplete, disabled }: { onComplete: (code: string) => void; disabled?: boolean }) {
  const [digits, setDigits] = useState(['', '', '', '', '', '']);
  const boxes = useRef<(HTMLInputElement | null)[]>([]);
  useEffect(() => { boxes.current[0]?.focus(); }, []);
  const set = (i: number, v: string) => {
    const clean = v.replace(/\D/g, '');
    const next = [...digits];
    if (clean.length > 1) clean.slice(0, 6).split('').forEach((c, j) => { if (i + j < 6) next[i + j] = c; });
    else next[i] = clean;
    setDigits(next);
    const empty = next.findIndex((d) => !d);
    if (empty === -1) { onComplete(next.join('')); setDigits(['', '', '', '', '', '']); boxes.current[0]?.focus(); }
    else if (clean) boxes.current[Math.min(empty, 5)]?.focus();
  };
  return (
    <div className="otp">
      {digits.map((d, i) => (
        <input key={i} ref={(el) => { boxes.current[i] = el; }} value={d} inputMode="numeric" autoComplete={i === 0 ? 'one-time-code' : 'off'} disabled={disabled}
          aria-label={`Digit ${i + 1}`} maxLength={6} onChange={(e) => set(i, e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Backspace' && !d && i > 0) boxes.current[i - 1]?.focus(); }} />
      ))}
    </div>
  );
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-label={title} onClick={onClose}>
      <div className="dialog" style={wide ? { width: 'min(860px,100%)' } : undefined} onClick={(e) => e.stopPropagation()}>
        <div className="row between"><h2>{title}</h2><button className="btn sm light" onClick={onClose} aria-label="Close">×</button></div>
        {children}
      </div>
    </div>
  );
}

// --- Toast -----------------------------------------------------------------------
const ToastCtx = createContext<(msg: string) => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState<string>();
  const show = useCallback((m: string) => {
    setMsg(m);
    window.setTimeout(() => setMsg((cur) => (cur === m ? undefined : cur)), 3500);
  }, []);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      {msg && <div className="toast" role="status">{msg}</div>}
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);

// --- Icons -----------------------------------------------------------------------
const P = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
export const Icon = {
  home: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M3 11l9-8 9 8" /><path d="M5 10v10h14V10" /></svg>,
  chart: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M3 3v18h18" /><path d="M7 15l4-5 4 3 5-7" /></svg>,
  doc: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" /><path d="M14 3v6h6M8 13h8M8 17h5" /></svg>,
  cash: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><rect x="2" y="6" width="20" height="12" rx="2" /><circle cx="12" cy="12" r="2.5" /><path d="M6 12h.01M18 12h.01" /></svg>,
  send: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M22 2L11 13" /><path d="M22 2l-7 20-4-9-9-4z" /></svg>,
  list: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /></svg>,
  user: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><circle cx="12" cy="8" r="4" /><path d="M4 21c1-4 4-6 8-6s7 2 8 6" /></svg>,
  scale: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M12 3v18M5 21h14M6 7h12M6 7l-3 7h6zM18 7l-3 7h6z" /></svg>,
  clip: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><rect x="5" y="4" width="14" height="17" rx="2" /><path d="M9 4h6v3H9zM9 12h6M9 16h4" /></svg>,
  check: () => <svg width="20" height="20" viewBox="0 0 24 24" {...P} stroke="#137a46"><circle cx="12" cy="12" r="10" /><path d="M8 12l3 3 5-6" /></svg>,
  tick: () => <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#137a46" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5" /></svg>,
  camera: () => <svg width="34" height="34" viewBox="0 0 24 24" {...P}><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" /><circle cx="12" cy="13" r="4" /></svg>,
  shield: () => <svg width="22" height="22" viewBox="0 0 24 24" {...P}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></svg>,
  lock: () => <svg width="22" height="22" viewBox="0 0 24 24" {...P}><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>,
  pin: () => <svg width="22" height="22" viewBox="0 0 24 24" {...P}><path d="M12 22s7-7 7-12a7 7 0 0 0-14 0c0 5 7 12 7 12z" /><circle cx="12" cy="10" r="2.5" /></svg>,
  users: () => <svg width="22" height="22" viewBox="0 0 24 24" {...P}><circle cx="9" cy="8" r="3.5" /><path d="M2 21c.7-3.5 3.3-5.5 7-5.5s6.3 2 7 5.5" /><path d="M16 4.5a3.5 3.5 0 0 1 0 7M22 21c-.4-2.4-1.7-4-3.6-4.9" /></svg>,
  msg: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>,
};
