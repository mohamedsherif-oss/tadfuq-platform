import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, type InboxMessage, type Persona } from '../api';
import { useI18n } from '../i18n';
import { landingFor, useSession } from '../session';
import { useErrorText, useToast } from './ui';

// Demo panel: the SMS/email inbox (codes appear here instead of being sent),
// the demo companies of the manual's appendix, and buttons standing in for
// back-office staff. Shown only when the API runs in demo mode.

export interface DemoAction { label: string; run: () => Promise<unknown> }
const Ctx = createContext<{ setActions: (a: DemoAction[]) => void; enabled: boolean; open: () => void }>({ setActions: () => {}, enabled: false, open: () => {} });

export function useDemoActions(actions: DemoAction[], deps: unknown[]) {
  const { setActions } = useContext(Ctx);
  useEffect(() => { setActions(actions); return () => setActions([]); /* eslint-disable-next-line */ }, deps);
}
export const useDemo = () => useContext(Ctx);

export function DemoProvider({ children }: { children: ReactNode }) {
  const [enabled, setEnabled] = useState(false);
  const [actions, setActions] = useState<DemoAction[]>([]);
  const [show, setShow] = useState(false);
  useEffect(() => { api.settings().then((s) => setEnabled(s.demo)).catch(() => setEnabled(false)); }, []);
  const open = useCallback(() => setShow(true), []);
  return (
    <Ctx.Provider value={{ setActions, enabled, open }}>
      {children}
      {enabled && <DemoPanel actions={actions} show={show} setShow={setShow} />}
    </Ctx.Provider>
  );
}

function DemoPanel({ actions, show, setShow }: { actions: DemoAction[]; show: boolean; setShow: (b: boolean) => void }) {
  const { t, dateTime } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const errText = useErrorText();
  const [inbox, setInbox] = useState<InboxMessage[]>([]);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [busy, setBusy] = useState<string>();
  const [unread, setUnread] = useState(0);
  const to = s.inboxTo;

  useEffect(() => {
    if (!to) { setInbox([]); return; }
    let seen = 0;
    const load = () => api.demo.inbox(to).then((m) => { setInbox(m); if (!show && m.length > seen && seen > 0) setUnread((u) => u + m.length - seen); seen = m.length; }).catch(() => undefined);
    void load();
    const id = window.setInterval(load, 2_500);
    return () => window.clearInterval(id);
  }, [to, show]);
  useEffect(() => { if (show) { setUnread(0); api.demo.personas().then(setPersonas).catch(() => undefined); } }, [show]);

  const run = async (a: DemoAction) => {
    setBusy(a.label);
    try { await a.run(); window.dispatchEvent(new Event('tadfuq:refresh')); toast(`${t('done')}: ${a.label}`); } catch (e) { toast(errText(e)); } finally { setBusy(undefined); }
  };
  const signInAs = async (p: Persona) => {
    setBusy(p.key);
    try {
      if (!p.password) { s.setInboxTo(p.mobileE164); nav('/signin/sms', { state: { mobile: p.mobile } }); setShow(false); return; }
      const r = await api.demo.signIn(p.mobileE164);
      const me = await s.begin(r.token);
      nav(landingFor(me)); setShow(false);
    } catch (e) { toast(errText(e)); } finally { setBusy(undefined); }
  };

  return (
    <>
      <button className="demo-fab" onClick={() => setShow(!show)} aria-expanded={show}>
        {t('demoPanel')}{unread > 0 && <span className="count">{unread}</span>}
      </button>
      {show && (
        <aside className="demo-drawer" aria-label={t('demoPanel')}>
          <div className="row between"><b>{t('demoPanel')}</b><button className="btn sm light" onClick={() => setShow(false)}>×</button></div>
          <p className="small soft">{t('demoHint')}</p>
          {actions.length > 0 && (
            <section className="stack" style={{ gap: 8 }}>
              <h3 className="small-h">{t('demoControls')}</h3>
              <p className="small soft">{t('demoStaffNote')}</p>
              {actions.map((a) => <button key={a.label} className="btn sm ghost" style={{ justifyContent: 'flex-start', whiteSpace: 'normal', textAlign: 'start' }} disabled={!!busy} onClick={() => run(a)}>{busy === a.label ? t('loading') : a.label}</button>)}
            </section>
          )}
          <section className="stack" style={{ gap: 8 }}>
            <h3 className="small-h">{t('demoInbox')}{to ? ` · ${to}` : ''}</h3>
            {inbox.length === 0 ? <p className="small soft">{t('demoEmpty')}</p> : inbox.map((m, i) => (
              <div key={i} className={`sms${m.kind === 'code' ? ' code' : ''}`}>
                <span className="small soft">{m.channel === 'email' ? '✉' : '💬'} {dateTime(m.at)}</span>
                <span>{m.text}</span>
              </div>
            ))}
          </section>
          <section className="stack" style={{ gap: 8 }}>
            <h3 className="small-h">{t('demoPersonas')}</h3>
            {personas.map((p) => (
              <button key={p.key} className="persona" disabled={!!busy} onClick={() => signInAs(p)}>
                <b>{p.company}</b>
                <span className="small soft">{p.story}</span>
                <span className="small num" style={{ direction: 'ltr', unicodeBidi: 'isolate' }}>{p.mobile} · {p.password ? `${t('demoPassword')}: ${p.password}` : t('demoNoPassword')}</span>
              </button>
            ))}
          </section>
        </aside>
      )}
    </>
  );
}
