import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type ApplicationView, type KycCheck, type KycSession, type Owner } from '../../api';
import { useI18n, ltr, type TKey } from '../../i18n';
import { formatIban, isValidIban, makeIban, parseNid, randomDigits } from '../../lib';
import { useSession } from '../../session';
import { Capture } from '../../components/Capture';
import { useDemoActions } from '../../components/Demo';
import { Checks, CodeInput, Field, Icon, Loading, Modal, Steps, useErrorText, type CheckState } from '../../components/ui';
import { PageTop } from '../app/Layout';

const STEP_KEYS: TKey[] = ['st_link', 'st_payout', 'st_documents', 'st_owners', 'st_identity', 'st_submit'];

export function Application() {
  const { t, tk, date } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const errText = useErrorText();
  const [view, setView] = useState<ApplicationView>();
  const [step, setStep] = useState(0);
  const [loading, setLoading] = useState(true);
  const hasSme = Boolean(s.me?.sme);

  const load = async () => {
    if (!hasSme) { setLoading(false); return; }
    try { const v = await api.application(); setView(v); return v; } finally { setLoading(false); }
  };
  const inited = useRef(false);
  // Open at the first unfinished step on arrival; after linking, stay on the proposed limit.
  useEffect(() => { void load().then((v) => { if (v && !inited.current) setStep(firstOpen(v)); inited.current = true; }); /* eslint-disable-next-line */ }, [hasSme]);

  const status = view?.sme.status;
  useDemoActions(status === 'in_review' ? [
    { label: t('demoApprove'), run: async () => { await api.demo.decide('approved', 'advance'); const m = await s.refresh(); await load(); if (m?.sme?.status === 'active') nav('/app'); } },
    { label: t('demoApproveFactoring'), run: async () => { await api.demo.decide('approved', 'factoring'); await s.refresh(); nav('/app'); } },
    { label: t('demoDecline'), run: async () => { await api.demo.decide('declined'); await s.refresh(); await load(); } },
  ] : [], [status]);

  if (loading) return <Loading />;
  const update = async (p: Promise<ApplicationView>, next?: boolean) => { const v = await p; setView(v); if (next) setStep((x) => Math.min(5, x + 1)); await s.refresh(); return v; };

  if (view && status === 'in_review') {
    return (
      <>
        <PageTop title={t('reviewTitle')} sub={t('reviewSub')} />
        <div className="card stack lg" style={{ maxWidth: 640 }}>
          <Checks items={[{ label: t('rv1'), state: 'done', note: view.sme.submittedAt && date(view.sme.submittedAt) }, { label: t('rv2'), state: 'run' }, { label: t('rv3'), state: 'wait' }]} />
          <p className="soft">{t('reviewMeanwhile')}</p>
          <div className="row"><Link className="btn ghost" to="/app/invoices">{t('pInvoices')}</Link><Link className="btn ghost" to="/app/advisory">{t('pAdvisory')}</Link><Link className="btn ghost" to="/app/account">{t('pAccount')}</Link></div>
          {view.payoutAccount && view.payoutAccount.status !== 'verified' && <PayoutVerification view={view} onChange={setView} />}
        </div>
      </>
    );
  }
  if (view && status === 'declined') {
    return (
      <>
        <PageTop title={t('declinedTitle')} />
        <div className="card stack" style={{ maxWidth: 640 }}>
          {view.sme.decision?.note && <div className="panel stack" style={{ gap: 4 }}><b>{t('declinedNote')}</b><span>{view.sme.decision.note}</span></div>}
          <Link to="/app/advisory" className="btn ghost">{t('pAdvisory')}</Link>
        </div>
      </>
    );
  }

  const done = view ? doneFlags(view) : [false, false, false, false, false, false];
  return (
    <>
      <PageTop title={t('appTitle')} sub={t('appSub')} />
      <Steps labels={STEP_KEYS.map((k) => t(k))} current={step} done={done} onPick={view ? setStep : undefined} />
      <div className="card pad-lg stack lg" style={{ maxWidth: 860 }}>
        {step === 0 && <LinkStep view={view} onLinked={async (v) => { setView(v); await s.refresh(); }} onNext={() => setStep(1)} />}
        {step === 1 && view && <PayoutStep view={view} onSave={(b) => update(api.setPayout(b))} onChange={setView} onNext={() => setStep(2)} />}
        {step === 2 && view && <DocumentsStep view={view} onUpload={(b) => update(api.uploadDoc(b))} onRemove={(id) => update(api.removeDoc(id))} onNext={() => setStep(3)} />}
        {step === 3 && view && <OwnersStep view={view} onSave={(o) => update(api.saveOwner(o))} onRemove={(id) => update(api.removeOwner(id))} onNext={() => setStep(4)} />}
        {step === 4 && view && <IdentityStep view={view} onDone={async () => { await update(api.application()); }} onNext={() => setStep(5)} />}
        {step === 5 && view && <SubmitStep view={view} goTo={setStep} onSubmit={async () => { try { await update(api.submitApplication()); } catch (e) { throw new Error(errText(e)); } }} />}
      </div>
      {!view && <p className="small soft">{tk('linkDemoHint')}</p>}
    </>
  );
}

const firstOpen = (v: ApplicationView) => { const d = doneFlags(v); const i = d.findIndex((x) => !x); return i === -1 ? 5 : i; };
const doneFlags = (v: ApplicationView) => {
  const c = v.checklist;
  return [c.etaLinked, c.payoutAccount, c.documents, c.owners && c.signatory, c.identity, v.sme.status !== 'draft'];
};

// --- Step 1 ------------------------------------------------------------------------------
function LinkStep({ view, onLinked, onNext }: { view?: ApplicationView; onLinked: (v: ApplicationView) => void; onNext: () => void }) {
  const { t, list, money, num } = useI18n();
  const errText = useErrorText();
  const [f, setF] = useState({ tax: '', name: '', sector: '0' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  if (view?.sme.etaLink) {
    const l = view.sme.etaLink;
    return (
      <div className="stack lg">
        <div className="stack"><h2>{t('limitTitle')}</h2><p className="sub">{t('limitSub')}</p></div>
        <div className="big">{money(l.proposedLimit)}</div>
        <div className="kpis">
          <div className="kpi"><span>{t('turnover')}</span><b className="num">{money(l.turnover12m)}</b></div>
          <div className="kpi"><span>{t('monthsHistory')}</span><b className="num">{num(l.monthsHistory)}</b></div>
          <div className="kpi"><span>{t('invoicesIssued')}</span><b className="num">{num(l.invoicesIssued)}</b></div>
        </div>
        <p className="small soft">{view.sme.legalName} · {t('taxNo')} <span className="num">{ltr(view.sme.taxRegistrationNo)}</span></p>
        <button className="btn lg" onClick={onNext}>{t('continue')}</button>
      </div>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(undefined);
    try { onLinked(await api.link({ taxRegistrationNo: f.tax, legalName: f.name, sector: list('sectors')[Number(f.sector)] })); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  return (
    <form className="stack lg" onSubmit={submit}>
      <div className="stack"><h2>{t('linkTitle')}</h2><p className="sub">{t('linkSub')}</p></div>
      <div className="grid2f">
        <Field label={t('taxNo')} hint={t('taxNoHint')}><input className="ltr num" inputMode="numeric" value={f.tax} onChange={(e) => setF({ ...f, tax: e.target.value.replace(/\D/g, '').slice(0, 9) })} placeholder="7XXXXXXXX" /></Field>
        <Field label={t('sector')}><select value={f.sector} onChange={(e) => setF({ ...f, sector: e.target.value })}>{list('sectors').map((o, i) => <option key={o} value={i}>{o}</option>)}</select></Field>
      </div>
      <Field label={t('legalName')}><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoComplete="organization" /></Field>
      {err && <div className="alertbox">{err}</div>}
      <button className="btn lg" disabled={busy || f.tax.length !== 9 || f.name.trim().length < 2}><Icon.lock />{busy ? t('loading') : t('authorise')}</button>
      <p className="small soft">{t('linkDemoHint')} · <button type="button" className="btn link small" onClick={() => setF({ tax: '734512998', name: 'Sphinx Trading (demo)', sector: '2' })}>734512998</button></p>
    </form>
  );
}

// --- Step 2 ------------------------------------------------------------------------------
function PayoutStep({ view, onSave, onChange, onNext }: { view: ApplicationView; onSave: (b: { bank: string; holder: string; iban: string }) => Promise<unknown>; onChange: (v: ApplicationView) => void; onNext: () => void }) {
  const { t, list } = useI18n();
  const errText = useErrorText();
  const [f, setF] = useState({ bank: list('banks')[0], holder: view.sme.legalName, iban: '' });
  const [edit, setEdit] = useState(!view.payoutAccount);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const valid = isValidIban(f.iban);
  const locked = view.sme.status !== 'draft';
  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(undefined);
    try { await onSave({ ...f, iban: f.iban.replace(/\s+/g, '') }); setEdit(false); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  return (
    <div className="stack lg">
      <div className="stack"><h2>{t('payoutTitle')}</h2><p className="sub">{t('payoutSub')}</p></div>
      {edit && !locked ? (
        <form className="stack" onSubmit={save}>
          <div className="grid2f">
            <Field label={t('bank')}><select value={f.bank} onChange={(e) => setF({ ...f, bank: e.target.value })}>{list('banks').map((b) => <option key={b}>{b}</option>)}</select></Field>
            <Field label={t('holder')} hint={t('holderHint')}><input value={f.holder} onChange={(e) => setF({ ...f, holder: e.target.value })} /></Field>
          </div>
          <Field label={t('iban')} hint={f.iban ? <span className={valid ? 'good' : 'bad'}>{valid ? t('ibanValid') : t('ibanInvalid')}</span> : t('ibanHint')}>
            <input className="ltr num" value={f.iban} onChange={(e) => setF({ ...f, iban: e.target.value.toUpperCase() })} placeholder="EG00 0000 0000 0000 0000 0000 0000 0" autoComplete="off" />
          </Field>
          <div><button type="button" className="btn link small" onClick={() => setF({ ...f, iban: formatIban(makeIban(`0019${randomDigits(21)}`)) })}>{t('ibanSample')}</button></div>
          {err && <div className="alertbox">{err}</div>}
          <div className="row"><button className="btn" disabled={busy || !valid || f.holder.length < 2}>{t('save')}</button>{view.payoutAccount && <button type="button" className="btn light" onClick={() => setEdit(false)}>{t('cancel')}</button>}</div>
        </form>
      ) : view.payoutAccount && (
        <div className="panel stack">
          <div className="row between"><b>{view.payoutAccount.bank}</b>{!locked && <button className="btn sm light" onClick={() => setEdit(true)}>{t('edit')}</button>}</div>
          <span>{view.payoutAccount.holder}</span>
          <span className="num" dir="ltr" style={{ textAlign: 'start' }}>{view.payoutAccount.ibanMasked}</span>
          {locked && <span className="small soft">{t('payoutLocked')}</span>}
        </div>
      )}
      {view.payoutAccount && <PayoutVerification view={view} onChange={onChange} />}
      {view.payoutAccount && !edit && <button className="btn lg" onClick={onNext}>{t('continue')}</button>}
    </div>
  );
}

export function PayoutVerification({ view, onChange }: { view: ApplicationView; onChange: (v: ApplicationView) => void }) {
  const { t, date } = useI18n();
  const errText = useErrorText();
  const [amount, setAmount] = useState('');
  const [demo, setDemo] = useState<{ ref: string; amount: string }>();
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const a = view.payoutAccount!;
  useEffect(() => { if (a.status === 'sent') api.demo.testTransfer().then(setDemo).catch(() => undefined); }, [a.status]);
  const confirm = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(undefined);
    try { onChange(await api.confirmTest(amount)); } catch (x) { setErr(errText(x)); try { onChange(await api.application()); } catch { /* ignore */ } } finally { setBusy(false); }
  };
  const ref = ltr(a.testRef);
  return (
    <div className={`card stack tt tt-${a.status}`}>
      <div className="row between"><b>{a.status === 'pending' ? t('tt_pending') : a.status === 'sent' ? t('tt_sent') : a.status === 'verified' ? t('tt_verified') : t('tt_failed')}</b>
        <span className={`pill ${a.status === 'verified' ? 'p-green' : a.status === 'failed' ? 'p-red' : 'p-amber'}`}>{a.status === 'verified' ? t('tt_verified') : a.status === 'failed' ? t('tt_failed') : '…'}</span></div>
      <p className="small soft">{a.status === 'pending' ? t('tt_pendingText', { ref }) : a.status === 'sent' ? t('tt_sentText', { ref }) : a.status === 'verified' ? t('tt_verifiedText') : t('tt_failedText')}</p>
      {a.status === 'sent' && (
        <form className="stack" onSubmit={confirm}>
          {demo && <div className="alertbox info small">{t('tt_demo', { ref: ltr(demo.ref), amount: demo.amount })}</div>}
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <Field label={t('tt_amount')}><input className="ltr num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" style={{ maxWidth: 160 }} /></Field>
            <button className="btn" disabled={busy || !amount}>{t('tt_confirm')}</button>
          </div>
          <span className="small soft">{t('tt_attempts', { n: 5 - a.attempts, date: a.deadline ? date(a.deadline) : '' })}</span>
          {err && <div className="alertbox">{err}</div>}
          <span className="small soft">{t('tt_never')}</span>
        </form>
      )}
    </div>
  );
}

// --- Step 3 ------------------------------------------------------------------------------
const DOC_KINDS = ['commercial_register', 'tax_card', 'signatory_id', 'bank_letter', 'other'];
function DocumentsStep({ view, onUpload, onRemove, onNext }: { view: ApplicationView; onUpload: (b: { kind: string; fileName: string; data: string }) => Promise<unknown>; onRemove: (id: string) => Promise<unknown>; onNext: () => void }) {
  const { t, tk, num } = useI18n();
  const errText = useErrorText();
  const [busy, setBusy] = useState<string>();
  const [err, setErr] = useState<string>();
  const up = async (kind: string, file?: File, sample?: boolean) => {
    setBusy(kind); setErr(undefined);
    try {
      if (sample) await onUpload({ kind, fileName: `${kind}-sample.pdf`, data: samplePdf(kind) });
      else if (file) {
        if (file.size > 5 * 1024 * 1024) throw new Error('5 MB');
        await onUpload({ kind, fileName: file.name, data: await readAsDataUrl(file) });
      }
    } catch (x) { setErr(errText(x)); } finally { setBusy(undefined); }
  };
  const docs = view.documents;
  return (
    <div className="stack lg">
      <div className="stack"><h2>{t('docsTitle2')}</h2><p className="sub">{t('docsSub')}</p></div>
      <div className="stack">
        {DOC_KINDS.map((k) => {
          const d = docs.filter((x) => x.kind === k).at(-1);
          return (
            <div key={k} className={`doc-row${d ? ' done' : ''}`}>
              <div className="who grow"><b>{tk(`doc_${k}`)}</b><small>{d ? `${d.fileName} · ${num(Math.round(d.bytes / 1024))} KB` : tk(`doc_${k}_h`)}</small></div>
              {d && <span className="pill p-green">{t('uploaded')}</span>}
              <label className={`btn sm ${d ? 'light' : 'ghost'}`}>
                {busy === k ? t('loading') : d ? t('replace') : t('upload')}
                <input type="file" hidden accept="application/pdf,image/jpeg,image/png" capture="environment" disabled={!!busy} onChange={(e) => up(k, e.target.files?.[0])} />
              </label>
              {!d && <button className="btn sm light" disabled={!!busy} onClick={() => up(k, undefined, true)}>{t('sampleFile')}</button>}
              {d && view.sme.status === 'draft' && <button className="btn sm light" aria-label={t('remove')} onClick={() => onRemove(d.id)}>×</button>}
            </div>
          );
        })}
      </div>
      {err && <div className="alertbox">{err}</div>}
      <button className="btn lg" disabled={!view.checklist.documents} onClick={onNext}>{t('continue')}</button>
    </div>
  );
}

const readAsDataUrl = (f: File) => new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(f); });
function samplePdf(kind: string) {
  const body = `%PDF-1.4\n% Tadfuq demo sample: ${kind}\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n${'SPECIMEN '.repeat(40)}`;
  return `data:application/pdf;base64,${btoa(body)}`;
}

// --- Step 4 ------------------------------------------------------------------------------
function OwnersStep({ view, onSave, onRemove, onNext }: { view: ApplicationView; onSave: (o: Omit<Owner, 'id'> & { id?: string }) => Promise<unknown>; onRemove: (id: string) => Promise<unknown>; onNext: () => void }) {
  const { t, tk, date } = useI18n();
  const [editing, setEditing] = useState<Partial<Owner> & { idNumberRaw?: string }>();
  const c = view.checklist;
  const locked = view.sme.status !== 'draft';
  return (
    <div className="stack lg">
      <div className="stack"><h2>{t('ownersTitle')}</h2><p className="sub">{t('ownersSub')}</p></div>
      <div className="stack" style={{ gap: 6 }}>
        <div className="sharebar"><i style={{ width: `${Math.min(100, c.sharesDeclared)}%` }} className={c.owners ? 'ok' : ''} /><b style={{ insetInlineStart: `${c.minShares}%` }} /></div>
        <span className="small">{t('sharesBar', { n: c.sharesDeclared, min: c.minShares })}</span>
      </div>
      {view.owners.map((o) => (
        <div key={o.id} className="doc-row done">
          <div className="who grow"><b>{o.fullName}</b><small>{o.roles.map((r) => tk(`role_${r}`)).join(' · ')} · {o.nationality} · <span className="num">{ltr(o.idNumber)}</span> · {date(o.dateOfBirth)}{o.pep ? ` · ${t('pep')}` : ''}</small></div>
          <span className="pill p-blue num">{o.sharePct}%</span>
          {!locked && <button className="btn sm light" onClick={() => onRemove(o.id)}>{t('remove')}</button>}
        </div>
      ))}
      {locked ? <p className="small soft">{t('ownersLocked')}</p> : <button className="btn ghost" onClick={() => setEditing({ roles: ['owner'], nationality: 'Egyptian', sharePct: 0, pep: false, fullName: view.owners.length ? '' : view.user.fullName })}>+ {t('addPerson')}</button>}
      <button className="btn lg" disabled={!c.owners || !c.signatory} onClick={onNext}>{t('continue')}</button>
      {editing && <OwnerForm initial={editing} onClose={() => setEditing(undefined)} onSave={async (o) => { await onSave(o); setEditing(undefined); }} />}
    </div>
  );
}

function OwnerForm({ initial, onClose, onSave }: { initial: Partial<Owner>; onClose: () => void; onSave: (o: Omit<Owner, 'id'>) => Promise<void> }) {
  const { t, tk, lang } = useI18n();
  const errText = useErrorText();
  const [f, setF] = useState({ fullName: initial.fullName ?? '', roles: initial.roles ?? ['owner'], nationality: initial.nationality ?? 'Egyptian', idNumber: '', dateOfBirth: '', sharePct: String(initial.sharePct ?? ''), pep: initial.pep ?? false });
  const [err, setErr] = useState<string>();
  const nid = parseNid(f.idNumber, lang);
  useEffect(() => { if (nid && !f.dateOfBirth) setF((x) => ({ ...x, dateOfBirth: nid.dob })); /* eslint-disable-next-line */ }, [nid?.dob]);
  const toggle = (r: Owner['roles'][number]) => setF({ ...f, roles: f.roles.includes(r) ? f.roles.filter((x) => x !== r) : [...f.roles, r] });
  const save = async (e: FormEvent) => {
    e.preventDefault(); setErr(undefined);
    try { await onSave({ fullName: f.fullName, roles: f.roles, nationality: f.nationality, idNumber: f.idNumber, dateOfBirth: f.dateOfBirth, sharePct: Number(f.sharePct) || 0, pep: f.pep }); } catch (x) { setErr(errText(x)); }
  };
  return (
    <Modal title={t('addPerson')} onClose={onClose}>
      <form className="stack" onSubmit={save}>
        <Field label={t('personName')}><input value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} /></Field>
        <Field label={t('roles')}>
          <div className="row">{(['owner', 'director', 'signatory'] as const).map((r) => <label key={r} className="check"><input type="checkbox" checked={f.roles.includes(r)} onChange={() => toggle(r)} />{tk(`role_${r}`)}</label>)}</div>
        </Field>
        <div className="grid2f">
          <Field label={t('nationality')}><input value={f.nationality} onChange={(e) => setF({ ...f, nationality: e.target.value })} /></Field>
          <Field label={t('idNumber')} hint={nid ? t('nidRead', { dob: nid.dob, gov: nid.gov, gender: t(nid.male ? 'male' : 'female') }) : undefined}><input className="ltr num" value={f.idNumber} onChange={(e) => setF({ ...f, idNumber: e.target.value.replace(/\s/g, '') })} /></Field>
          <Field label={t('dob')}><input className="ltr" type="date" value={f.dateOfBirth} onChange={(e) => setF({ ...f, dateOfBirth: e.target.value })} /></Field>
          <Field label={t('share')}><input className="ltr num" inputMode="decimal" value={f.sharePct} onChange={(e) => setF({ ...f, sharePct: e.target.value.replace(/[^\d.]/g, '') })} /></Field>
        </div>
        <label className="check"><input type="checkbox" checked={f.pep} onChange={(e) => setF({ ...f, pep: e.target.checked })} /><span><b>{t('pep')}</b><br /><span className="small soft">{t('pepHelp')}</span></span></label>
        {err && <div className="alertbox">{err}</div>}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn light" onClick={onClose}>{t('cancel')}</button><button className="btn" disabled={!f.fullName || !f.roles.length || f.idNumber.length < 6 || !f.dateOfBirth}>{t('save')}</button></div>
      </form>
    </Modal>
  );
}

// --- Step 5: identity ----------------------------------------------------------------------
const CHECK_LABEL: Record<KycCheck['name'], TKey> = { document_authentic: 'chkDocument', data_match: 'chkData', face_match: 'chkFace', liveness: 'chkLiveness', sanctions: 'chkSanctions' };
const CHECK_ORDER: KycCheck['name'][] = ['document_authentic', 'data_match', 'face_match', 'liveness', 'sanctions'];

function IdentityStep({ view, onDone, onNext }: { view: ApplicationView; onDone: () => Promise<void>; onNext: () => void }) {
  const { t, lang, date } = useI18n();
  const errText = useErrorText();
  const verified = view.sme.kycStatus === 'verified';
  const [phase, setPhase] = useState<'intro' | 'capture' | 'checking' | 'result'>(verified ? 'result' : 'intro');
  const [name, setName] = useState(view.user.fullName || view.owners.find((o) => o.roles.includes('signatory'))?.fullName || '');
  const [nid, setNid] = useState('');
  const [side, setSide] = useState<'front' | 'back' | 'selfie'>('front');
  const [photos, setPhotos] = useState<Partial<Record<'front' | 'back' | 'selfie', string>>>({});
  const [session, setSession] = useState<KycSession | undefined>(view.kyc);
  const [states, setStates] = useState<CheckState[]>(CHECK_ORDER.map(() => 'wait'));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const info = parseNid(nid, lang);

  const begin = async () => {
    setBusy(true); setErr(undefined);
    try { setSession(await api.startKyc(name, nid)); setPhase('capture'); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  const setPhoto = (v?: string) => {
    const next = { ...photos, [side]: v };
    setPhotos(next);
    if (v) { const n = (['front', 'back', 'selfie'] as const).find((k) => !next[k]); if (n) setTimeout(() => setSide(n), 300); }
  };
  const submit = async () => {
    if (!session) return;
    setBusy(true); setErr(undefined);
    try {
      for (const k of ['front', 'back', 'selfie'] as const) await api.kycImage(session.id, k, photos[k]!);
      setPhase('checking');
      const p = api.completeKyc(session.id);
      for (let i = 0; i < CHECK_ORDER.length; i++) {
        setStates((s) => s.map((x, j) => (j === i ? 'run' : x)));
        await new Promise((r) => setTimeout(r, 550));
        setStates((s) => s.map((x, j) => (j === i ? 'done' : x)));
      }
      const r = await p;
      setSession(r);
      await onDone();
      setPhase('result');
    } catch (x) { setErr(errText(x)); setPhase('capture'); } finally { setBusy(false); }
  };

  return (
    <div className="stack lg">
      <div className="stack"><h2>{t('identityTitle')}</h2><p className="sub">{t('identitySub')}</p></div>
      {phase === 'intro' && (
        <div className="stack">
          <Field label={t('nameAsId')}><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label={t('nid')} hint={info ? t('nidRead', { dob: date(info.dob), gov: info.gov, gender: t(info.male ? 'male' : 'female') }) : t('nidHint')}>
            <input className="ltr num" value={nid} onChange={(e) => setNid(e.target.value.replace(/\D/g, '').slice(0, 14))} inputMode="numeric" placeholder="2XXXXXXXXXXXXX" />
          </Field>
          <p className="small soft">{t('kycAttempts', { n: view.kycAttemptsLeft })} · {t('idDemo')} <button type="button" className="btn link small" onClick={() => setNid('28805152101249')}>{t('nidSample')}</button></p>
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg" disabled={!info || name.trim().split(/\s+/).length < 2 || busy || view.kycAttemptsLeft <= 0} onClick={begin}>{busy ? t('loading') : t('continue')}</button>
        </div>
      )}
      {phase === 'capture' && (
        <div className="stack">
          <div className="capture-tabs" role="tablist">
            {(['front', 'back', 'selfie'] as const).map((k, i) => (
              <button key={k} type="button" role="tab" aria-selected={side === k} className={`capture-tab${side === k ? ' on' : ''}${photos[k] ? ' done' : ''}`} onClick={() => setSide(k)}>
                <span className="dot">{photos[k] ? '✓' : i + 1}</span>{t(k === 'front' ? 'idFront' : k === 'back' ? 'idBack' : 'idSelfie')}
              </button>
            ))}
          </div>
          <Capture side={side} value={photos[side]} onChange={setPhoto} sampleName={name} />
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg" disabled={busy || !photos.front || !photos.back || !photos.selfie} onClick={submit}>{busy ? t('loading') : t('continue')}</button>
        </div>
      )}
      {phase === 'checking' && <div className="panel stack"><b>{t('idChecking')}</b><Checks items={CHECK_ORDER.map((n, i) => ({ label: t(CHECK_LABEL[n]), state: states[i] }))} /></div>}
      {phase === 'result' && (
        <div className="stack">
          <div className={`alert${(session?.status ?? (verified ? 'verified' : '')) === 'verified' ? ' ok' : ''}`}>
            <h3>{(session?.status === 'verified' || verified) ? t('kyc_verified') : t('kyc_rejected')}</h3>
            {session?.result?.reasons.map((r) => <span key={r} className="small">{r}</span>)}
          </div>
          {session?.result && <Checks items={CHECK_ORDER.map((n) => { const c = session.result!.checks.find((x) => x.name === n); return { label: t(CHECK_LABEL[n]), state: c?.passed ? 'done' : 'fail', note: c?.score !== undefined ? `${Math.round(c.score * 100)}%` : undefined }; })} />}
          {(session?.status === 'verified' || verified) ? <button className="btn lg" onClick={onNext}>{t('continue')}</button>
            : <button className="btn lg ghost" disabled={view.kycAttemptsLeft <= 0} onClick={() => { setPhase('intro'); setPhotos({}); setSide('front'); setStates(CHECK_ORDER.map(() => 'wait')); }}>{t('retry')}</button>}
        </div>
      )}
    </div>
  );
}

// --- Step 6 ------------------------------------------------------------------------------
function SubmitStep({ view, goTo, onSubmit }: { view: ApplicationView; goTo: (i: number) => void; onSubmit: () => Promise<void> }) {
  const { t } = useI18n();
  const s = useSession();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [emailOpen, setEmailOpen] = useState(false);
  const c = view.checklist;
  const rows: { key: TKey; ok: boolean; step?: number; vars?: Record<string, number> }[] = [
    { key: 'ck_etaLinked', ok: c.etaLinked, step: 0 }, { key: 'ck_payoutAccount', ok: c.payoutAccount, step: 1 }, { key: 'ck_documents', ok: c.documents, step: 2 },
    { key: 'ck_owners', ok: c.owners, step: 3, vars: { n: c.sharesDeclared } }, { key: 'ck_signatory', ok: c.signatory, step: 3 }, { key: 'ck_identity', ok: c.identity, step: 4 }, { key: 'ck_emailConfirmed', ok: c.emailConfirmed },
  ];
  const ready = rows.every((r) => r.ok);
  const submit = async () => { setBusy(true); setErr(undefined); try { await onSubmit(); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); } };
  return (
    <div className="stack lg">
      <div className="stack"><h2>{t('submitTitle')}</h2><p className="sub">{t('submitSub', { min: c.minShares })}</p></div>
      <ul className="checks">
        {rows.map((r) => (
          <li key={r.key} className={r.ok ? 'done' : 'fail'}>
            <span className="s" aria-hidden="true">{r.ok ? '✓' : '!'}</span>{t(r.key, r.vars)}
            {!r.ok && (r.step !== undefined ? <button className="btn sm link" style={{ marginInlineStart: 'auto' }} onClick={() => goTo(r.step!)}>{t('edit')}</button>
              : <button className="btn sm link" style={{ marginInlineStart: 'auto' }} onClick={() => setEmailOpen(true)}>{t('confirmEmailNow')}</button>)}
          </li>
        ))}
      </ul>
      {err && <div className="alertbox">{err}</div>}
      <button className="btn lg" disabled={!ready || busy} onClick={submit}>{busy ? t('loading') : t('submitApp')}</button>
      {emailOpen && <EmailConfirm onClose={async () => { setEmailOpen(false); await s.refresh(); goTo(5); }} />}
    </div>
  );
}

export function EmailConfirm({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const s = useSession();
  const errText = useErrorText();
  const [email, setEmail] = useState(s.me?.user.email ?? '');
  const [sent, setSent] = useState<{ devCode?: string }>();
  const [err, setErr] = useState<string>();
  return (
    <Modal title={t('setupEmail')} onClose={onClose}>
      {!sent ? (
        <div className="row"><input className="ltr grow" type="email" value={email} onChange={(e) => setEmail(e.target.value)} aria-label={t('contactEmail')} />
          <button className="btn" onClick={async () => { try { setSent(await api.setEmail(email)); s.setInboxTo(email.toLowerCase()); } catch (x) { setErr(errText(x)); } }}>{t('sendCode')}</button></div>
      ) : (
        <div className="stack">
          <span className="small">{t('emailCodeSent', { email })}</span>
          {sent.devCode && <div className="alertbox info">{t('codeDemo', { code: sent.devCode })}</div>}
          <CodeInput onComplete={async (c) => { try { await api.confirmEmail(c); s.setInboxTo(s.me?.user.mobile); onClose(); } catch (x) { setErr(errText(x)); } }} />
        </div>
      )}
      {err && <div className="alertbox">{err}</div>}
    </Modal>
  );
}
