import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { FactoringStatus, Grade } from '../api';
import { useI18n, type Key } from '../i18n';

export function Logo({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 30 30" aria-hidden="true">
      <rect width="30" height="30" rx="8" fill="#1F5FA8" />
      <path d="M5 19c4-8 8-8 10-3s6 5 10-3" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    ref.current?.querySelector<HTMLElement>('button, a, textarea')?.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog" ref={ref}>{children}</div>
    </div>
  );
}

const ToastCtx = createContext<(msg: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState<string>();
  const timer = useRef<number>(undefined);
  const show = useCallback((m: string) => {
    setMsg(m);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMsg(undefined), 3600);
  }, []);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      {msg && <div className="toast" role="status">{msg}</div>}
    </ToastCtx.Provider>
  );
}

export function GradePill({ grade, eligible = true }: { grade?: Grade; eligible?: boolean }) {
  const { t } = useI18n();
  if (!eligible || !grade || grade === 'D') return <span className="pill pX">{t('notEligible')}</span>;
  return <span className={`pill ${grade === 'A' ? 'pA' : grade === 'B' ? 'pF' : 'pC'}`}>{t('grade', { g: grade })}</span>;
}

const statusKey: Record<FactoringStatus, Key> = {
  offered: 'stOffered', accepted: 'stAccepted', disbursed: 'stDisbursed', settled: 'stSettled',
  declined: 'stDeclined', expired: 'stExpired', cancelled: 'stCancelled',
};
export function StatusPill({ status }: { status: FactoringStatus }) {
  const { t } = useI18n();
  const cls = status === 'disbursed' || status === 'settled' ? 'pA' : status === 'accepted' ? 'pC' : status === 'offered' ? 'pF' : 'pX';
  return <span className={`pill ${cls}`}>{t(statusKey[status])}</span>;
}

/** Runs through a list of steps one by one, for the processing animation. */
export function Steps({ steps, done }: { steps: { label: string; detail?: string }[]; done: number }) {
  return (
    <ul className="steps">
      {steps.map((s, i) => (
        <li key={i} className={i < done ? 'done' : i === done ? 'run' : ''}>
          <span className="s">{i < done ? '✓' : ''}</span>
          <span>{s.label}{s.detail && i < done && <small className="mono">{s.detail}</small>}</span>
        </li>
      ))}
    </ul>
  );
}

export function useStepper() {
  const [done, setDone] = useState(-1);
  // The API call runs first; the steps then play back what it did, so a failure never shows a ticked step.
  const run = useCallback(async (count: number, work: () => Promise<void>, delay = 650) => {
    setDone(0);
    try { await work(); } catch (e) { setDone(-1); throw e; }
    for (let i = 1; i <= count; i++) {
      await new Promise((r) => setTimeout(r, delay));
      setDone(i);
    }
  }, []);
  return { done, run, reset: () => setDone(-1) };
}

/**
 * Strips the "(demo)" marker from fictional names (the whole app is labelled as a demo)
 * and isolates the name, so a Latin name ending in "." reads correctly inside Arabic text.
 */
export const clean = (name?: string) => `\u2068${(name ?? '').replace(/\s*\(demo\)$/, '')}\u2069`;
