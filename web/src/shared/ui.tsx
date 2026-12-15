import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { ApiError, useApi } from './api';
import { useI18n, type Key } from './i18n';

export function Page({ title, subtitle, actions, children }: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="page">
      <header className="page-head">
        <div>
          <h1>{title}</h1>
          {subtitle && <p className="muted">{subtitle}</p>}
        </div>
        {actions && <div className="actions">{actions}</div>}
      </header>
      {children}
    </section>
  );
}

export function Card({ title, actions, children, className }: { title?: string; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={`card ${className ?? ''}`}>
      {(title || actions) && <div className="card-head">{title && <h2>{title}</h2>}{actions && <div className="actions">{actions}</div>}</div>}
      {children}
    </div>
  );
}

export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'good' | 'warn' | 'bad' }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="stat-hint muted">{hint}</div>}
    </div>
  );
}

const TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = {
  active: 'good', ok: 'good', verified: 'good', paid: 'good', settled: 'good', posted: 'good', issued: 'good', valid: 'good', approved: 'good',
  registered: 'good', completed: 'good', submitted: 'info', disbursed: 'info', in_batch: 'info', accepted: 'info', offered: 'info', open: 'info',
  in_progress: 'info', pending_approval: 'warn', pending: 'warn', edd_required: 'warn', due: 'warn', reopened: 'warn', draft: 'warn',
  covenant_breach: 'bad', held_by_bank: 'warn', in_review: 'warn', invited: 'warn', pending_verification: 'warn', str_proposed: 'warn',
  failed: 'bad', defaulted: 'bad', overdue: 'bad', written_off: 'bad', frozen: 'bad', prohibited: 'bad', declined: 'bad', rejected: 'bad',
  cancelled: 'bad', expired: 'bad', suspended: 'bad', differences: 'bad', critical: 'bad', high: 'bad', medium: 'warn', low: 'good', str_filed: 'bad',
};
export function Badge({ code }: { code?: string }) {
  const { label } = useI18n();
  if (!code) return null;
  return <span className={`badge ${TONES[code] ?? 'info'}`}>{label(code)}</span>;
}

export interface Column<T> { header: string; render: (row: T) => ReactNode; align?: 'end'; width?: string }
export function Table<T>({ rows, columns, rowKey, empty, selectable }: {
  rows: T[] | undefined; columns: Column<T>[]; rowKey: (r: T) => string; empty?: string;
  selectable?: { selected: Set<string>; onToggle: (id: string) => void; canSelect?: (r: T) => boolean };
}) {
  const { t } = useI18n();
  if (!rows) return <Loading />;
  if (!rows.length) return <p className="empty">{empty ?? t('common.empty')}</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {selectable && <th aria-label={t('common.select')} />}
            {columns.map((c, i) => <th key={i} className={c.align === 'end' ? 'end' : undefined} style={c.width ? { width: c.width } : undefined}>{c.header}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const id = rowKey(r);
            return (
              <tr key={id} className={selectable?.selected.has(id) ? 'selected' : undefined}>
                {selectable && (
                  <td>
                    <input type="checkbox" aria-label={t('common.select')} checked={selectable.selected.has(id)} disabled={selectable.canSelect ? !selectable.canSelect(r) : false}
                      onChange={() => selectable.onToggle(id)} />
                  </td>
                )}
                {columns.map((c, i) => <td key={i} className={c.align === 'end' ? 'end num' : undefined}>{c.render(r)}</td>)}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function Loading() {
  const { t } = useI18n();
  return <p className="muted loading" role="status">{t('common.loading')}</p>;
}

export function ErrorBanner({ error }: { error?: Error | null }) {
  const { t } = useI18n();
  if (!error) return null;
  const msg = error instanceof ApiError
    ? error.status === 403 ? t('error.forbidden') : error.status >= 500 ? t('error.server') : error.message
    : t('error.network');
  return <div className="banner bad" role="alert">{msg}</div>;
}

export function Notice({ text, tone = 'good' }: { text?: string; tone?: 'good' | 'warn' | 'info' }) {
  if (!text) return null;
  return <div className={`banner ${tone}`} role="status">{text}</div>;
}

/** Runs an action with a busy flag, the error from the API, and a success message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [notice, setNotice] = useState<string>();
  const run = useCallback(async <T,>(fn: () => Promise<T>, success?: string): Promise<T | undefined> => {
    setBusy(true); setError(null); setNotice(undefined);
    try {
      const r = await fn();
      if (success) setNotice(success);
      return r;
    } catch (e) {
      setError(e as Error);
      return undefined;
    } finally { setBusy(false); }
  }, []);
  return { run, busy, error, notice, setError, setNotice };
}

export function Button({ children, onClick, variant = 'primary', busy, disabled, type = 'button', title }: {
  children: ReactNode; onClick?: () => void; variant?: 'primary' | 'ghost' | 'danger' | 'secondary'; busy?: boolean; disabled?: boolean; type?: 'button' | 'submit'; title?: string;
}) {
  return (
    <button type={type} className={`btn ${variant}`} onClick={onClick} disabled={disabled || busy} aria-busy={busy || undefined} title={title}>
      {children}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint && <small className="muted">{hint}</small>}
    </div>
  );
}

export function Modal({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const { t } = useI18n();
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="card-head"><h2>{title}</h2><button className="btn ghost" onClick={onClose} aria-label={t('common.close')}>×</button></div>
        {children}
      </div>
    </div>
  );
}

export function Tabs<K extends string>({ tabs, value, onChange }: { tabs: { key: K; label: string }[]; value: K; onChange: (k: K) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((x) => (
        <button key={x.key} role="tab" aria-selected={x.key === value} className={x.key === value ? 'tab on' : 'tab'} onClick={() => onChange(x.key)}>{x.label}</button>
      ))}
    </div>
  );
}

/**
 * The one-time code step of an e-signature (FRA Decree 140). In development the API's
 * mock provider shows the code, so demos work without a phone.
 */
export function SigningCode({ onSubmit, busy, phone, titleKey = 'sign.code' }: { onSubmit: (code: string) => void; busy?: boolean; phone?: string; titleKey?: Key }) {
  const { t } = useI18n();
  const api = useApi();
  const [code, setCode] = useState('');
  const [demo, setDemo] = useState<string>();
  const dev = import.meta.env.VITE_AUTH_MODE !== 'keycloak';
  return (
    <form className="signing" onSubmit={(e) => { e.preventDefault(); onSubmit(code.trim()); }}>
      <Field label={t(titleKey)} hint={t('sign.codeHint')}>
        {(id) => <input id={id} inputMode="numeric" autoComplete="one-time-code" pattern="\d{4,8}" value={code} onChange={(e) => setCode(e.target.value)} required dir="ltr" />}
      </Field>
      <div className="actions">
        <Button type="submit" busy={busy}>{t('sign.submit')}</Button>
        {dev && (
          <Button variant="ghost" onClick={async () => {
            const r = await api.get<{ signingCode?: string }>(`/dev/inbox?phone=${encodeURIComponent(phone ?? '')}`);
            setDemo(r.signingCode); if (r.signingCode) setCode(r.signingCode);
          }}>{t('sign.demoCode')}</Button>
        )}
      </div>
      {demo && <small className="muted">{t('sign.demoShown', { code: demo })}</small>}
    </form>
  );
}

export function Money({ egp }: { egp?: number }) {
  const { money } = useI18n();
  return <span className="num">{money(egp)}</span>;
}
export function MoneyP({ p }: { p?: number }) {
  const { moneyP } = useI18n();
  return <span className="num">{moneyP(p)}</span>;
}
export function DateText({ iso }: { iso?: string }) {
  const { date } = useI18n();
  return <span>{date(iso)}</span>;
}

export const todayIso = () => new Date().toISOString().slice(0, 10);
export const addDaysIso = (day: string, n: number) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
