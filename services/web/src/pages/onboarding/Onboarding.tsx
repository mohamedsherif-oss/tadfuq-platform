import { useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { api, type KycCheck, type KycSession } from '../../api';
import { useI18n, type TKey } from '../../i18n';
import { formatIban, isValidIban, makeIban, parseNid, randomDigits } from '../../lib';
import { useSession } from '../../session';
import { Capture } from '../../components/Capture';
import { Checks, Field, Icon, Loading, Stepper, useErrorText, type CheckState } from '../../components/ui';
import { PublicShell } from '../Public';

function Frame({ step, wide, children }: { step: number; wide?: boolean; children: React.ReactNode }) {
  return (
    <PublicShell minimal>
      <div className="auth">
        <div className={`auth-box${wide ? ' wide' : ''}`}>
          <Stepper step={step} />
          {children}
        </div>
      </div>
    </PublicShell>
  );
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- Step 2: company ------------------------------------------------------------------
export function CompanyStep() {
  const { t, list } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const errText = useErrorText();
  const [f, setF] = useState({ legalName: '', taxNo: '', crNo: '', sector: '0', iban: '', role: '0' });
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  if (!s.token) return <Navigate to="/register" replace />;
  if (s.sme) return <Navigate to="/onboarding/identity" replace />;
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });

  const errors = {
    legalName: f.legalName.trim().length < 2 ? t('required') : undefined,
    taxNo: !/^\d{9}$/.test(f.taxNo) ? t('taxNoHint') : undefined,
    iban: !isValidIban(f.iban) ? t('ibanHint') : undefined,
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (Object.values(errors).some(Boolean)) return;
    setBusy(true); setErr(undefined);
    try {
      const sme = await api.createSme({ legalName: f.legalName.trim(), taxRegistrationNo: f.taxNo, commercialRegistryNo: f.crNo || undefined, payoutIban: f.iban.replace(/\s+/g, '').toUpperCase() });
      s.setSme(sme);
      nav('/onboarding/identity');
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };

  return (
    <Frame step={1}>
      <form className="stack lg" onSubmit={submit} noValidate>
        <div className="stack"><h1>{t('coTitle')}</h1><p className="sub">{t('coSub')}</p></div>
        <Field label={t('legalName')} error={touched ? errors.legalName : undefined}>
          <input value={f.legalName} onChange={set('legalName')} autoComplete="organization" aria-invalid={touched && !!errors.legalName} />
        </Field>
        <div className="grid2f">
          <Field label={t('taxNo')} hint={t('taxNoHint')} error={touched ? errors.taxNo : undefined}>
            <input className="ltr" value={f.taxNo} onChange={(e) => setF({ ...f, taxNo: e.target.value.replace(/\D/g, '').slice(0, 9) })} inputMode="numeric" placeholder="5XX XXX XXX" aria-invalid={touched && !!errors.taxNo} />
          </Field>
          <Field label={`${t('crNo')} (${t('optional')})`}>
            <input className="ltr" value={f.crNo} onChange={set('crNo')} inputMode="numeric" />
          </Field>
          <Field label={t('sector')}>
            <select value={f.sector} onChange={set('sector')}>{list('sectors').map((o, i) => <option key={o} value={i}>{o}</option>)}</select>
          </Field>
          <Field label={t('role')}>
            <select value={f.role} onChange={set('role')}>{list('roles').map((o, i) => <option key={o} value={i}>{o}</option>)}</select>
          </Field>
        </div>
        <Field label={t('iban')} hint={t('ibanHint')} error={touched ? errors.iban : undefined}>
          <input className="ltr" value={f.iban} onChange={set('iban')} placeholder="EG00 0000 0000 0000 0000 0000 0000 0" autoComplete="off" aria-invalid={touched && !!errors.iban} />
        </Field>
        <div><button type="button" className="btn link small" onClick={() => setF({ ...f, iban: formatIban(makeIban(`0019${randomDigits(21)}`)), taxNo: f.taxNo || `5${randomDigits(8)}` })}>{t('ibanSample')}</button></div>
        {err && <div className="alertbox">{err}</div>}
        <button className="btn lg block" disabled={busy}>{busy ? t('loading') : t('continue')}</button>
      </form>
    </Frame>
  );
}

// --- Step 3: identity (e-KYC) ---------------------------------------------------------------
const CHECK_LABEL: Record<KycCheck['name'], TKey> = {
  document_authentic: 'chkDocument', data_match: 'chkData', face_match: 'chkFace', liveness: 'chkLiveness', sanctions: 'chkSanctions',
};
const CHECK_ORDER: KycCheck['name'][] = ['document_authentic', 'data_match', 'face_match', 'liveness', 'sanctions'];

export function IdentityStep() {
  const { t, lang, date } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const errText = useErrorText();
  const [phase, setPhase] = useState<'intro' | 'capture' | 'checking' | 'result'>('intro');
  const [nid, setNid] = useState('');
  const [side, setSide] = useState<'front' | 'back' | 'selfie'>('front');
  const [photos, setPhotos] = useState<Partial<Record<'front' | 'back' | 'selfie', string>>>({});
  const [session, setSession] = useState<KycSession>();
  const [states, setStates] = useState<CheckState[]>(CHECK_ORDER.map(() => 'wait'));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  if (!s.sme) return <Navigate to={s.token ? '/onboarding/company' : '/register'} replace />;
  if (s.sme.kycStatus === 'verified' && phase !== 'result') return <Navigate to="/onboarding/connect" replace />;
  const sme = s.sme;
  const fullName = s.user?.fullName ?? '';
  const info = parseNid(nid, lang);

  const begin = async () => {
    setBusy(true); setErr(undefined);
    try {
      setSession(await api.startKyc(sme.id, fullName, nid));
      setPhase('capture');
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };

  const setPhoto = (v?: string) => {
    const next = { ...photos, [side]: v };
    setPhotos(next);
    if (v) { const nextSide = (['front', 'back', 'selfie'] as const).find((k) => !next[k]); if (nextSide) setTimeout(() => setSide(nextSide), 350); }
  };

  const submit = async () => {
    if (!session) return;
    setBusy(true); setErr(undefined);
    try {
      for (const k of ['front', 'back', 'selfie'] as const) await api.kycImage(session.id, k, photos[k]!);
      setPhase('checking');
      const resultP = api.completeKyc(session.id);
      // Reveal checks one by one while the provider answers.
      for (let i = 0; i < CHECK_ORDER.length; i++) {
        setStates((st) => st.map((x, j) => (j === i ? 'run' : x)));
        await wait(650);
        setStates((st) => st.map((x, j) => (j === i ? 'done' : x)));
      }
      const done = await resultP;
      setStates(CHECK_ORDER.map((n) => (done.result?.checks.find((c) => c.name === n)?.passed ? 'done' : 'fail')));
      setSession(done);
      await s.refreshSme();
      setPhase('result');
    } catch (e) { setErr(errText(e)); setPhase('capture'); } finally { setBusy(false); }
  };

  const retry = () => { setPhase('intro'); setPhotos({}); setSide('front'); setStates(CHECK_ORDER.map(() => 'wait')); setSession(undefined); };

  return (
    <Frame step={2} wide={phase === 'capture'}>
      <div className="stack"><h1>{t('idTitle')}</h1><p className="sub">{t('idSub')}</p></div>

      {phase === 'intro' && (
        <div className="stack lg">
          <div className="panel stack">
            <b>{t('idNeed')}</b>
            <div className="feat"><Icon.check /><span>{t('idNeed1')}</span></div>
            <div className="feat"><Icon.check /><span>{t('idNeed2')}</span></div>
          </div>
          <Field label={t('fullName')}><input value={fullName} disabled /></Field>
          <Field label={t('nid')} hint={info ? t('nidRead', { dob: date(info.dob), gov: info.gov, gender: t(info.male ? 'male' : 'female') }) : t('nidHint')}>
            <input className="ltr num" value={nid} onChange={(e) => setNid(e.target.value.replace(/\D/g, '').slice(0, 14))} inputMode="numeric" placeholder="2XXXXXXXXXXXXX" />
          </Field>
          <div><button type="button" className="btn link small" onClick={() => setNid('28805152101249')}>{t('nidSample')}</button></div>
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg block" disabled={!info || busy} onClick={begin}>{busy ? t('loading') : t('startVerification')}</button>
        </div>
      )}

      {phase === 'capture' && (
        <div className="stack lg">
          <div className="capture-tabs" role="tablist">
            {(['front', 'back', 'selfie'] as const).map((k, i) => (
              <button key={k} type="button" role="tab" aria-selected={side === k} className={`capture-tab${side === k ? ' on' : ''}${photos[k] ? ' done' : ''}`} onClick={() => setSide(k)}>
                <span className="dot">{photos[k] ? '✓' : i + 1}</span>{t(k === 'front' ? 'idFront' : k === 'back' ? 'idBack' : 'idSelfie')}
              </button>
            ))}
          </div>
          <Capture side={side} value={photos[side]} onChange={setPhoto} sampleName={fullName} />
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg block" disabled={busy || !photos.front || !photos.back || !photos.selfie} onClick={submit}>{busy ? t('loading') : t('continue')}</button>
        </div>
      )}

      {phase === 'checking' && (
        <div className="card stack lg">
          <h2>{t('idChecking')}</h2>
          <Checks items={CHECK_ORDER.map((n, i) => ({ label: t(CHECK_LABEL[n]), state: states[i] }))} />
        </div>
      )}

      {phase === 'result' && session?.result && (
        <div className="stack lg">
          <div className={`alert${session.status === 'verified' ? ' ok' : ''}`}>
            <h2>{t(session.status === 'verified' ? 'idVerified' : 'idRejected')}</h2>
            <p>{session.status === 'verified' ? t('idVerifiedSub', { name: fullName.split(' ')[0] }) : t('idRejectedSub')}</p>
          </div>
          <div className="card">
            <Checks items={CHECK_ORDER.map((n) => {
              const c = session.result!.checks.find((x) => x.name === n);
              return { label: t(CHECK_LABEL[n]), state: c?.passed ? 'done' : 'fail', note: c?.score !== undefined ? `${Math.round(c.score * 100)}%` : undefined };
            })} />
          </div>
          {session.status === 'verified'
            ? <button className="btn lg block" onClick={() => nav('/onboarding/connect')}>{t('continue')}</button>
            : <button className="btn lg block ghost" onClick={retry}>{t('retry')}</button>}
        </div>
      )}
    </Frame>
  );
}

// --- Step 4: connect ETA and bank ---------------------------------------------------------------
export function ConnectStep() {
  const { t } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const errText = useErrorText();
  const [cid, setCid] = useState('');
  const [secret, setSecret] = useState('');
  const [phase, setPhase] = useState<'form' | 'running'>('form');
  const [states, setStates] = useState<CheckState[]>(['wait', 'wait', 'wait', 'wait']);
  const [err, setErr] = useState<string>();

  if (!s.sme) return <Navigate to={s.token ? '/onboarding/company' : '/register'} replace />;
  if (s.sme.kycStatus !== 'verified') return <Navigate to="/onboarding/identity" replace />;
  if (s.sme.etaConnected && phase === 'form') return <Navigate to="/onboarding/done" replace />;
  const sme = s.sme;

  const run = async () => {
    setPhase('running'); setErr(undefined);
    const mark = (i: number, st: CheckState) => setStates((x) => x.map((v, j) => (j === i ? st : v)));
    try {
      mark(0, 'run'); await wait(700);
      const p = api.connectEta(sme.id, cid, secret);
      mark(0, 'done'); mark(1, 'run'); await wait(1100);
      const r = await p;
      mark(1, 'done'); mark(2, 'run'); await wait(900);
      mark(2, 'done'); mark(3, 'run'); await wait(900);
      mark(3, 'done');
      sessionStorage.setItem('tadfuq.import', JSON.stringify({ n: r.sync.created, m: r.reconcile?.matched ?? 0 }));
      await s.refreshSme();
      nav('/onboarding/done');
    } catch (e) {
      setErr(errText(e)); setPhase('form'); setStates(['wait', 'wait', 'wait', 'wait']);
    }
  };

  return (
    <Frame step={3}>
      <div className="stack"><h1>{t('cnTitle')}</h1><p className="sub">{t('cnSub')}</p></div>
      {phase === 'form' ? (
        <div className="stack lg">
          <div className="card stack">
            <div className="row between"><h3>{t('etaBox')}</h3><span className="pill p-grey">{t('notConnected')}</span></div>
            <p className="soft small">{t('etaHow')}</p>
            <div className="grid2f">
              <Field label={t('clientId')}><input className="ltr" value={cid} onChange={(e) => setCid(e.target.value)} autoComplete="off" /></Field>
              <Field label={t('clientSecret')}><input className="ltr" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" /></Field>
            </div>
            <div><button type="button" className="btn link small" onClick={() => { setCid(`tadfuq-${randomDigits(6)}`); setSecret(randomDigits(24)); }}>{t('etaSample')}</button></div>
          </div>
          <div className="card stack">
            <div className="row between"><h3>{t('bankBox')}</h3><span className="pill p-blue">{formatIban(sme.payoutIban ?? '')}</span></div>
            <p className="soft small">{t('bankText', { iban: '⁦' + (sme.payoutIban ?? '').slice(-4).padStart(8, '•') + '⁩' })}</p>
          </div>
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg block" disabled={!cid || !secret} onClick={run}>{t('connectNow')}</button>
        </div>
      ) : (
        <div className="card stack lg">
          <h2>{t('cnRunning')}</h2>
          <Checks items={(['cnStep1', 'cnStep2', 'cnStep3', 'cnStep4'] as const).map((k, i) => ({ label: t(k), state: states[i] }))} />
        </div>
      )}
    </Frame>
  );
}

// --- Step 5: done ---------------------------------------------------------------------------
export function DoneStep() {
  const { t, num } = useI18n();
  const s = useSession();
  const [imp] = useState<{ n: number; m: number } | undefined>(() => { try { return JSON.parse(sessionStorage.getItem('tadfuq.import') ?? ''); } catch { return undefined; } });
  useEffect(() => { void s.refreshSme(); /* eslint-disable-next-line */ }, []);
  if (!s.ready) return <Loading />;
  if (!s.sme) return <Navigate to="/" replace />;
  return (
    <Frame step={4}>
      <div className="alert ok stack">
        <h1>{t('doneTitle')}</h1>
        <p>{t('doneSub', { company: s.sme.legalName })}</p>
        {imp && <p className="small">{t('cnResult', { n: num(imp.n), m: num(imp.m) })}</p>}
      </div>
      <Link to="/app" className="btn lg block">{t('goDashboard')}</Link>
    </Frame>
  );
}
