import { createContext, useCallback, useContext, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '../api';
import { useI18n, type TKey } from '../i18n';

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

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label>{label}</label>
      {children}
      {error ? <span className="err">{error}</span> : hint ? <span className="hint">{hint}</span> : null}
    </div>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} />;
}

export function Stepper({ step }: { step: number }) {
  const { t } = useI18n();
  const steps: TKey[] = ['stepAccount', 'stepCompany', 'stepIdentity', 'stepConnect', 'stepDone'];
  return (
    <ol className="stepper" aria-label="Progress">
      {steps.map((k, i) => (
        <li key={k} className={i < step ? 'done' : i === step ? 'on' : ''} aria-current={i === step ? 'step' : undefined}>
          <i />{t(k)}
        </li>
      ))}
    </ol>
  );
}

export function Spinner() { return <span className="spinner" role="status" aria-label="Loading" />; }

export function Loading() {
  return <div className="center"><Spinner /></div>;
}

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
  const { t, lang } = useI18n();
  return (e: unknown): string => {
    if (e instanceof ApiError) {
      if (e.code === 'network') return t('errNetwork');
      // API messages are in English; in Arabic show the generic text plus the detail.
      return lang === 'ar' ? `${t('errGeneric')} (${e.message})` : e.message;
    }
    return t('errGeneric');
  };
}

// --- Toast -----------------------------------------------------------------------
const ToastCtx = createContext<(msg: string) => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState<string>();
  const show = useCallback((m: string) => {
    setMsg(m);
    window.setTimeout(() => setMsg((cur) => (cur === m ? undefined : cur)), 3200);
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
  chart: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M3 3v18h18" /><path d="M7 15l4-5 4 3 5-7" /></svg>,
  doc: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" /><path d="M14 3v6h6M8 13h8M8 17h5" /></svg>,
  cash: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><rect x="2" y="6" width="20" height="12" rx="2" /><circle cx="12" cy="12" r="2.5" /><path d="M6 12h.01M18 12h.01" /></svg>,
  send: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M22 2L11 13" /><path d="M22 2l-7 20-4-9-9-4z" /></svg>,
  list: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /></svg>,
  gear: () => <svg width="18" height="18" viewBox="0 0 24 24" {...P}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>,
  check: () => <svg width="20" height="20" viewBox="0 0 24 24" {...P} stroke="#137a46"><circle cx="12" cy="12" r="10" /><path d="M8 12l3 3 5-6" /></svg>,
  camera: () => <svg width="34" height="34" viewBox="0 0 24 24" {...P}><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" /><circle cx="12" cy="13" r="4" /></svg>,
  shield: () => <svg width="20" height="20" viewBox="0 0 24 24" {...P}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></svg>,
};
