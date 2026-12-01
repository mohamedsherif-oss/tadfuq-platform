import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, type ApplicationView, type Complaint } from '../../api';
import { useI18n, ltr } from '../../i18n';
import { useSession } from '../../session';
import { Field, LangToggle, Loading, Modal, useErrorText, useLoad, useToast } from '../../components/ui';
import { PayoutVerification, EmailConfirm } from '../apply/Application';
import { AdvisoryCatalogue, AdvisoryForm, CATEGORIES, FraNote } from '../site/Site';
import { PageTop } from './Layout';

export function Account() {
  const { t, tk, money, pct, date, dateTime } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const errText = useErrorText();
  const hasSme = Boolean(s.me?.sme);
  const a = useLoad(() => (hasSme ? api.account() : Promise.resolve(undefined)), [hasSme]);
  const sec = useLoad(() => api.security(), []);
  const app = useLoad(() => (hasSme ? api.application() : Promise.resolve(undefined)), [hasSme]);
  const [pwOpen, setPwOpen] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  if ((a.loading && !a.data && hasSme) || (sec.loading && !sec.data)) return <Loading />;
  const d = a.data;
  const se = sec.data;

  const toggleSmsLocation = async (on: boolean) => {
    let password: string | undefined;
    try { await api.updateMethods({ smsLocationEnabled: on }); }
    catch (e) {
      if ((e as { code?: string }).code !== 'reauth') { toast(errText(e)); return; }
      password = window.prompt(t('reauth')) ?? undefined;
      if (!password) return;
      try { await api.updateMethods({ smsLocationEnabled: on, password }); } catch (x) { toast(errText(x)); return; }
    }
    await sec.reload();
  };

  return (
    <>
      <PageTop title={t('pAccount')} />
      <div className="account-grid">
        <section className="card stack">
          <h3>{t('acSignatory')}</h3>
          <div className="line"><span>{t('personName')}</span><b>{s.me?.user.fullName || '–'}</b></div>
          <div className="line"><span>{t('mobile')}</span><b className="num">{ltr(s.me?.user.mobile ?? '')}</b></div>
          <div className="line"><span>{t('contactEmail')}</span><b>{s.me?.user.email ?? '–'} {s.me?.user.emailConfirmed ? '✓' : <button className="btn link small" onClick={() => setEmailOpen(true)}>{t('confirmEmailNow')}</button>}</b></div>
        </section>

        {d && (
          <section className="card stack">
            <h3>{t('acIdentity')}</h3>
            <div className="line"><span>{t('statusLabel')}</span><span className={`pill ${d.identity.status === 'verified' ? 'p-green' : d.identity.status === 'rejected' ? 'p-red' : 'p-amber'}`}>{tk(`kyc_${d.identity.status}`)}</span></div>
            {d.identity.status === 'verified' && <>
              <div className="line"><span>{t('nameAsId')}</span><b>{d.identity.name}</b></div>
              <div className="line"><span>{t('nid')}</span><b className="num">{ltr(`**********${d.identity.nidLast4}`)}</b></div>
              <div className="line"><span>{t('dob')}</span><b>{d.identity.dateOfBirth && date(d.identity.dateOfBirth)}</b></div>
              {d.identity.at && <span className="small soft">{t('verifiedBy', { date: date(d.identity.at), provider: d.identity.provider ?? '' })}</span>}
            </>}
          </section>
        )}

        {d && (
          <section className="card stack">
            <h3>{t('acBusiness')}</h3>
            <div className="line"><span>{t('legalName')}</span><b>{d.business.legalName}</b></div>
            <div className="line"><span>{t('taxNo')}</span><b className="num">{ltr(d.business.taxRegistrationNo)}</b></div>
            {d.business.sector && <div className="line"><span>{t('sector')}</span><b>{d.business.sector}</b></div>}
            <div className="line"><span>{t('statusLabel')}</span><b>{tk(`co_${d.business.status}`)}</b></div>
            {d.business.etaLinkedAt && <span className="small soft">ETA · {t('etaLinkedOn', { date: date(d.business.etaLinkedAt) })}</span>}
          </section>
        )}

        {d?.payoutAccount && app.data && (
          <section className="card stack" id="payout">
            <h3>{t('acPayout')}</h3>
            <div className="line"><span>{t('bank')}</span><b>{d.payoutAccount.bank}</b></div>
            <div className="line"><span>{t('iban')}</span><b className="num">{ltr(`**** ${d.payoutAccount.ibanLast4}`)}</b></div>
            {d.payoutAccount.status === 'verified' ? <span className="pill p-green" style={{ alignSelf: 'flex-start' }}>{t('tt_verified')}</span>
              : <PayoutVerification view={app.data} onChange={(v: ApplicationView) => { app.setData(v); void a.reload(); }} />}
            <p className="small soft">{t('safetyNote')}</p>
          </section>
        )}

        {d?.terms && (
          <section className="card stack">
            <h3>{t('acTerms')}</h3>
            <div className="line"><span>{t('modelLabel')}</span><b>{t(d.terms.model === 'advance' ? 'model_advance' : 'model_factoring')}</b></div>
            <div className="line"><span>{t('creditLimit')}</span><b>{money(d.terms.creditLimit)}</b></div>
            {d.terms.model === 'advance' && <>
              <div className="line"><span>{t('feePer30')}</span><b>{pct(d.terms.monthlyFeeBps)}</b></div>
              <div className="line"><span>{t('advanceRate')}</span><b>{pct(d.terms.advanceRateBps)}</b></div>
              <div className="line"><span>{t('availableTerms')}</span><b>{d.terms.termsDays.join(' · ')} {t('days')}</b></div>
            </>}
            <div className="line"><span>{t('lateRate')}</span><b>{pct(d.terms.lateInterestMonthlyBps)} / 30 {t('days')}</b></div>
          </section>
        )}

        {d && d.owners.length > 0 && (
          <section className="card stack">
            <h3>{t('acOwners')}</h3>
            {d.owners.map((o) => <div key={o.id} className="line"><span className="who"><b>{o.fullName}</b><small>{o.roles.map((r) => tk(`role_${r}`)).join(' · ')}</small></span><b className="num">{o.sharePct}%</b></div>)}
            <span className="small soft">{t('ownersLocked')}</span>
          </section>
        )}

        {d && (
          <section className="card stack">
            <h3>{t('acTeam')}</h3>
            {d.team.map((u) => <div key={u.id} className="line"><span className="who"><b>{u.fullName}{u.you ? ` (${t('you')})` : ''}</b><small className="num">{ltr(u.mobile)}</small></span><span className="pill p-grey">{u.role}</span></div>)}
            <span className="small soft">{t('teamNote')}</span>
          </section>
        )}

        <section className="card stack">
          <h3>{t('acLanguage')}</h3>
          <div className="row"><LangToggle /></div>
          <span className="small soft">{t('langNote')}</span>
          <h3 style={{ marginTop: 10 }}>{t('acHelp')}</h3>
          <div className="row"><a className="btn sm ghost" href="https://wa.me/201000000000" target="_blank" rel="noreferrer">{t('whatsapp')}</a>
            <button className="btn sm light" onClick={async () => { await s.signOut(); nav('/'); }}>{t('signOut')}</button></div>
        </section>
      </div>

      {se && (
        <section className="card stack">
          <div className="row between"><h3>{t('acSecurity')}</h3><button className="btn sm ghost" onClick={() => setPwOpen(true)}>{t('changePassword')}</button></div>
          <div className="grid2f">
            <div className="stack" style={{ gap: 6 }}>
              <b className="small">{t('yourSecondStep')}</b>
              {se.steps.map((m) => <span key={m} className="pill p-blue" style={{ alignSelf: 'flex-start' }}>{tk(`m_${m}`)}</span>)}
            </div>
            <div className="stack" style={{ gap: 6 }}>
              <b className="small">{t('backupWays')}</b>
              {se.methods.filter((m) => !se.steps.includes(m)).map((m) => <span key={m} className="small">• {tk(`m_${m}`)}</span>)}
              <label className="check small"><input type="checkbox" checked={se.smsLocationEnabled} onChange={(e) => toggleSmsLocation(e.target.checked)} />{t('smsLocationToggle')}</label>
            </div>
          </div>
          <b className="small">{t('recentSignIns')}</b>
          <div className="scroll">
            <table>
              <thead><tr><th>{t('siTime')}</th><th>{t('siMethod')}</th><th className="hide-s">{t('siDevice')}</th><th>{t('siLocation')}</th><th className="hide-s">{t('siIp')}</th><th>{t('siOutcome')}</th></tr></thead>
              <tbody>
                {se.signIns.map((r) => (
                  <tr key={r.id}>
                    <td>{dateTime(r.at)}</td><td>{tk(`m_${r.method}`)}</td><td className="hide-s small">{shortDevice(r.device)}</td><td>{r.location ?? '–'}</td>
                    <td className="hide-s num small" dir="ltr">{r.ip}</td><td><span className={`pill ${r.outcome === 'success' ? 'p-green' : 'p-red'}`}>{tk(`so_${r.outcome}`)}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {hasSme && <Complaints />}
      {pwOpen && <ChangePassword onClose={() => setPwOpen(false)} />}
      {emailOpen && <EmailConfirm onClose={async () => { setEmailOpen(false); await s.refresh(); }} />}
    </>
  );
}

const shortDevice = (ua: string) => {
  const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : ua.slice(0, 20);
  const o = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return `${b}${o ? ` · ${o}` : ''}`;
};

function ChangePassword({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const errText = useErrorText();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [err, setErr] = useState<string>();
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(undefined);
    try { await api.changePassword(cur, next); toast(t('passwordChanged')); onClose(); } catch (x) { setErr(errText(x)); }
  };
  return (
    <Modal title={t('changePassword')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field label={t('currentPassword')}><input className="ltr" type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" /></Field>
        <Field label={t('newPassword')} hint={t('pwRules')}><input className="ltr" type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" /></Field>
        {err && <div className="alertbox">{err}</div>}
        <button className="btn" disabled={!cur || next.length < 10}>{t('save')}</button>
      </form>
    </Modal>
  );
}

// --- Complaints (signed in) ---------------------------------------------------------------
function Complaints() {
  const { t, tk, date, dateTime } = useI18n();
  const errText = useErrorText();
  const c = useLoad(() => api.complaints(), []);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string>();
  const open = c.data?.find((x) => x.id === openId);
  return (
    <section className="card stack" id="complaints">
      <div className="row between"><h3>{t('acComplaints')}</h3><button className="btn sm ghost" onClick={() => setCreating(true)}>{t('cmpNew')}</button></div>
      {!c.data?.length ? <span className="small soft">{t('cmpNone')}</span> : c.data.map((x) => (
        <button key={x.id} className="line plain" onClick={() => setOpenId(x.id)} style={{ textAlign: 'start', background: 'none', border: 0, borderBottom: '1px dashed var(--line)', cursor: 'pointer', width: '100%', font: 'inherit', color: 'inherit' }}>
          <span className="who"><b className="num">{ltr(x.ref)} · {x.subject}</b><small>{tk(`cmp_${x.category}`)} · {t('cmpDates', { first: date(x.firstReplyDue), answer: date(x.answerDue) })}</small></span>
          <span className={`pill ${x.status === 'resolved' ? 'p-green' : x.status === 'in_progress' ? 'p-blue' : 'p-amber'}`}>{tk(`cmp_${x.status}`)}</span>
        </button>
      ))}
      <FraNote />
      {creating && <NewComplaint onClose={() => setCreating(false)} onDone={async () => { setCreating(false); await c.reload(); }} />}
      {open && <ComplaintThread c={open} onClose={() => setOpenId(undefined)} onChange={async () => { await c.reload(); }} errText={errText} dateTime={dateTime} />}
    </section>
  );
}

function NewComplaint({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t, tk } = useI18n();
  const errText = useErrorText();
  const [f, setF] = useState({ category: 'payout_delay', subject: '', text: '', advanceRef: '' });
  const [err, setErr] = useState<string>();
  const submit = async (e: FormEvent) => { e.preventDefault(); try { await api.complain({ ...f, advanceRef: f.advanceRef || undefined }); onDone(); } catch (x) { setErr(errText(x)); } };
  return (
    <Modal title={t('cmpNew')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="grid2f">
          <Field label={t('cmpCategory')}><select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{CATEGORIES.map((c) => <option key={c} value={c}>{tk(`cmp_${c}`)}</option>)}</select></Field>
          <Field label={`${t('cmpAdvance')} (${t('optional')})`}><input className="ltr num" value={f.advanceRef} onChange={(e) => setF({ ...f, advanceRef: e.target.value.toUpperCase() })} placeholder="TQ-24201" /></Field>
        </div>
        <Field label={t('cmpSubject')}><input value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></Field>
        <Field label={t('cmpWhat')}><textarea rows={4} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} /></Field>
        {err && <div className="alertbox">{err}</div>}
        <button className="btn" disabled={f.subject.length < 3 || f.text.length < 10}>{t('send')}</button>
      </form>
    </Modal>
  );
}

function ComplaintThread({ c, onClose, onChange, errText, dateTime }: { c: Complaint; onClose: () => void; onChange: () => void; errText: (e: unknown) => string; dateTime: (s: string) => string }) {
  const { t, date } = useI18n();
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState<string>();
  return (
    <Modal title={`${ltr(c.ref)} · ${c.subject}`} onClose={onClose}>
      <span className="small soft">{t('cmpDates', { first: date(c.firstReplyDue), answer: date(c.answerDue) })}</span>
      <div className="thread">
        {c.messages.map((m, i) => <div key={i} className={`bubble ${m.from}`}><span className="small soft">{m.from === 'customer' ? t('cmpFromYou') : t('cmpFromUs')} · {dateTime(m.at)}</span><span>{m.text}</span></div>)}
      </div>
      {c.status !== 'resolved' && (
        <div className="row"><input className="grow" value={msg} onChange={(e) => setMsg(e.target.value)} placeholder={t('cmpReply')} />
          <button className="btn" disabled={msg.length < 2} onClick={async () => { try { await api.complaintMessage(c.id, msg); setMsg(''); onChange(); } catch (x) { setErr(errText(x)); } }}>{t('send')}</button></div>
      )}
      {err && <div className="alertbox">{err}</div>}
      <FraNote fra={c.fra} />
    </Modal>
  );
}

// --- Advisory (portal) ---------------------------------------------------------------------
export function PortalAdvisory() {
  const { t, tk, date } = useI18n();
  const toast = useToast();
  const errText = useErrorText();
  const d = useLoad(() => api.advisory(), []);
  const [form, setForm] = useState<{ plan: string; services: string[] }>();
  if (d.loading && !d.data) return <Loading />;
  if (!d.data) return <div className="alertbox">{errText(d.error)}</div>;
  return (
    <>
      <PageTop title={t('advTitle')} sub={t('advSub')} />
      <AdvisoryCatalogue catalogue={d.data.catalogue} retainer={d.data.retainerEgp} onRequest={(plan, services) => setForm({ plan, services })} />
      <section className="card stack">
        <h3>{t('advYourRequests')}</h3>
        {d.data.requests.length === 0 ? <span className="small soft">{t('advNone')}</span> : d.data.requests.map((r) => (
          <div key={r.id} className="line">
            <span className="who"><b className="num">{ltr(r.ref)} · {r.plan === 'retainer' ? t('advRetainer') : r.services.map((x) => tk(`adv_${x}`)).join(', ')}</b><small>{date(r.createdAt)}</small></span>
            <span className="row" style={{ gap: 6 }}><span className="pill p-blue">{tk(`adv_${r.status}`)}</span>
              {['received', 'proposal_ready'].includes(r.status) && <button className="btn sm light" onClick={async () => { try { await api.cancelAdvisory(r.id); await d.reload(); } catch (e) { toast(errText(e)); } }}>{t('advCancel')}</button>}</span>
          </div>
        ))}
      </section>
      {form && (
        <Modal title={t('advRequest')} onClose={() => setForm(undefined)}>
          <AdvisoryForm catalogue={d.data.catalogue} plan={form.plan} services={form.services}
            onSubmit={async (b) => { const r = await api.requestAdvisory({ plan: b.plan, services: b.services, message: b.message }); await d.reload(); return r.ref; }} />
        </Modal>
      )}
    </>
  );
}

// --- Activity -------------------------------------------------------------------------------
export function Activity() {
  const { t, dateTime } = useI18n();
  const errText = useErrorText();
  const a = useLoad(() => api.activity(), []);
  if (a.loading && !a.data) return <Loading />;
  if (!a.data) return <div className="alertbox">{errText(a.error)}</div>;
  return (
    <>
      <PageTop title={t('pActivity')} sub={t('actSub')} />
      <div className="card">
        {a.data.length === 0 ? <div className="empty">{t('actEmpty')}</div> : (
          <ul className="timeline">
            {a.data.map((e, i) => (
              <li key={i}><time>{dateTime(e.at)}</time><span><b>{e.action.replace(/[._]/g, ' ')}</b></span><span /><code dir="ltr" style={{ unicodeBidi: 'isolate' }}>{e.actor}{detail(e.details)}</code></li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
const detail = (d: Record<string, unknown>) => {
  const keep = ['ref', 'status', 'amount', 'grade', 'invoice', 'reason', 'side', 'kind', 'method', 'last4'];
  const p = keep.filter((k) => d[k] !== undefined && d[k] !== null && typeof d[k] !== 'object').map((k) => `${k}=${String(d[k])}`);
  return p.length ? ` · ${p.join(' ')}` : '';
};
