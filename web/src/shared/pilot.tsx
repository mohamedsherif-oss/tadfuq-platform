import { useEffect, useState } from 'react';
import type { SimulatedNotice } from './api';
import { useI18n } from './i18n';

let settings: Promise<{ pilot: boolean; simulated: string[] }> | undefined;
/** The API's public settings, fetched once: is this a pilot, and which outside services are simulated. */
export function usePilot() {
  const [s, setS] = useState<{ pilot: boolean; simulated: string[] }>({ pilot: false, simulated: [] });
  useEffect(() => {
    settings ??= fetch('/api/settings').then((r) => (r.ok ? r.json() : { pilot: false, simulated: [] })).catch(() => ({ pilot: false, simulated: [] }));
    let live = true;
    void settings.then((v) => { if (live) setS({ pilot: Boolean(v.pilot), simulated: v.simulated ?? [] }); });
    return () => { live = false; };
  }, []);
  return s;
}

/** Pilot banner: which outside services are simulated. Shows nothing outside a pilot. */
export function PilotBanner() {
  const { t } = useI18n();
  const { simulated } = usePilot();
  if (!simulated.length) return null;
  return (
    <div className="pilot-banner" role="note">
      <b>{t('pilot.title')}</b> {t('pilot.explain', { list: simulated.map((s) => t(`pilot.svc.${s}` as 'pilot.svc.sms')).join(' · ') })}
    </div>
  );
}

/** Pilot: shows the SMS a simulated provider would have sent to this person, so they can continue. */
export function SimulatedInbox() {
  const { t } = useI18n();
  const [items, setItems] = useState<(SimulatedNotice & { at: number })[]>([]);
  useEffect(() => {
    const on = (e: Event) => {
      const list = (e as CustomEvent<SimulatedNotice[]>).detail ?? [];
      setItems((old) => [...list.map((n) => ({ ...n, at: Date.now() })), ...old].slice(0, 4));
    };
    window.addEventListener('tadfuq:simulated', on);
    return () => window.removeEventListener('tadfuq:simulated', on);
  }, []);
  if (!items.length) return null;
  return (
    <aside className="sim-inbox" aria-live="polite" aria-label={t('pilot.inbox')}>
      <div className="sim-head"><b>{t('pilot.inbox')}</b><button type="button" className="btn ghost" onClick={() => setItems([])}>{t('common.close')}</button></div>
      {items.map((n) => (
        <div key={`${n.at}-${n.text}`} className="sim-msg">
          <small className="muted" dir="ltr">{t('pilot.smsTo', { to: n.to })}</small>
          <div>{n.text}</div>
        </div>
      ))}
    </aside>
  );
}
