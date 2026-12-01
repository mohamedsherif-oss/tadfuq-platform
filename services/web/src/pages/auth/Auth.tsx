import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { api, type Me, type Step } from '../../api';
import { useI18n, ltr } from '../../i18n';
import { landingFor, useSession } from '../../session';
import { Capture } from '../../components/Capture';
import { CodeInput, Field, Icon, Loading, useErrorText } from '../../components/ui';
import { SiteShell } from '../site/Site';

const EG_MOBILE = /^(?:\+?20|0020|0)?1[0125]\d{8}$/;
const cleanMobile = (m: string) => m.replace(/[\s-]/g, '');

function AuthBox({ children, wide }: { children: ReactNode; wide?: boolean }) {
  return <SiteShell><div className="auth"><div className={`auth-box${wide ? ' wide' : ''}`}>{children}</div></div></SiteShell>;
}

function Resend({ onResend }: { onResend: () => Promise<void> }) {
  const { t } = useI18n();
  const [wait, setWait] = useState(45);
  useEffect(() => { if (wait <= 0) return; const id = setTimeout(() => setWait(wait - 1), 1000); return () => clearTimeout(id); }, [wait]);
  return (
    <div className="row" style={{ justifyContent: 'center' }}>
      {wait > 0 ? <span className="soft small">{t('resendIn', { s: wait })}</span>
        : <button type="button" className="btn link" onClick={async () => { await onResend(); setWait(45); }}>{t('resend')}</button>}
    </div>
  );
}

// --- Password + second step ---------------------------------------------------------------
export function SignIn() {
  const { t, tk } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const errText = useErrorText();
  const [id, setId] = useState('');
  const [pw, setPw] = useState('');
  const [challenge, setChallenge] = useState<{ challengeId: string; methods: Step[]; primary: Step }>();
  const [method, setMethod] = useState<Step>();
  const [sent, setSent] = useState<{ devCode?: string; sentTo?: string }>();
  const [choosing, setChoosing] = useState(false);
  const [code, setCode] = useState<string>();
  const [selfie, setSelfie] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  if (s.me) return <Navigate to={landingFor(s.me)} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(undefined);
    try {
      const mobile = EG_MOBILE.test(cleanMobile(id)) ? cleanMobile(id) : undefined;
      if (mobile) s.setInboxTo(`+20${mobile.slice(-10)}`);
      const c = await api.login(id, pw);
      setChallenge(c);
      await start(c.challengeId, c.methods.includes(c.primary) ? c.primary : c.methods[0]);
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  const start = async (challengeId: string, m: Step) => {
    setMethod(m); setChoosing(false); setCode(undefined); setErr(undefined);
    const r = await api.loginStart(challengeId, m);
    setSent(r);
    if (m === 'email_location' && r.sentTo) s.setInboxTo(r.sentTo);
  };
  const finish = async (location?: { lat: number; lng: number }) => {
    if (!challenge || !code) return;
    setBusy(true); setErr(undefined);
    try {
      const r = await api.loginVerify({ challengeId: challenge.challengeId, code, location, selfie });
      const me = await s.begin(r.token, r);
      nav(landingFor(me), { replace: true });
    } catch (x) { setErr(errText(x)); setCode(undefined); } finally { setBusy(false); }
  };
  const shareLocation = () => {
    if (!navigator.geolocation) { setErr(t('locDenied')); return; }
    setBusy(true);
    navigator.geolocation.getCurrentPosition((p) => void finish({ lat: p.coords.latitude, lng: p.coords.longitude }), () => { setBusy(false); setErr(t('locDenied')); }, { timeout: 10_000, maximumAge: 600_000 });
  };

  if (challenge && method) {
    return (
      <AuthBox>
        <div className="stack"><h1>{t('secondTitle')}</h1><p className="sub">{t('secondSub')}</p></div>
        {choosing ? (
          <div className="stack">
            {challenge.methods.map((m) => (
              <button key={m} className="radio-card" onClick={() => start(challenge.challengeId, m)}>
                <span className="stack" style={{ gap: 2 }}><b>{tk(`m_${m}`)}</b><span className="small soft">{tk(`m_${m}_d`)}</span></span>
              </button>
            ))}
          </div>
        ) : (
          <div className="stack lg">
            <div className="panel row"><b>{tk(`m_${method}`)}</b></div>
            {!code ? (
              <>
                <p className="soft">{t('codeSub', { to: ltr(sent?.sentTo ?? '') })}</p>
                {sent?.devCode && <div className="alertbox info">{t('codeDemo', { code: sent.devCode })}</div>}
                <CodeInput onComplete={setCode} disabled={busy} />
                <Resend onResend={() => start(challenge.challengeId, method)} />
              </>
            ) : method === 'sms_selfie' ? (
              <div className="stack">
                <Capture side="selfie" value={selfie} onChange={setSelfie} sampleName="" />
                <button className="btn lg block" disabled={!selfie || busy} onClick={() => finish()}>{busy ? t('loading') : t('continue')}</button>
              </div>
            ) : (
              <div className="card stack">
                <div className="row" style={{ gap: 10 }}><Icon.pin /><b>{t('locWhy')}</b></div>
                <p className="soft small">{t('locWhyText')}</p>
                <button className="btn lg block" disabled={busy} onClick={shareLocation}>{busy ? t('loading') : t('locShare')}</button>
                {sent?.devCode && <button className="btn sm light" disabled={busy} onClick={() => finish({ lat: 30.044, lng: 31.236 })}>{t('locDemo')}</button>}
              </div>
            )}
            {err && <div className="alertbox">{err}</div>}
            {challenge.methods.length > 1 && <button className="btn link small" onClick={() => setChoosing(true)}>{t('chooseAnother')}</button>}
          </div>
        )}
      </AuthBox>
    );
  }

  return (
    <AuthBox>
      <form className="stack lg" onSubmit={submit}>
        <div className="stack"><h1>{t('signInTitle')}</h1><p className="sub">{t('signInSub')}</p></div>
        <Field label={t('identifier')}><input className="ltr" value={id} onChange={(e) => setId(e.target.value)} autoComplete="username" /></Field>
        <Field label={t('password')}><input className="ltr" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" /></Field>
        {err && <div className="alertbox">{err}</div>}
        <button className="btn lg block" disabled={busy || !id || !pw}>{busy ? t('loading') : t('signIn')}</button>
        <div className="row between small"><Link to="/signin/forgot">{t('forgot')}</Link></div>
        <div className="panel stack" style={{ gap: 6 }}><span className="small">{t('firstTime')}</span><Link to="/signin/sms" className="btn ghost">{t('firstTimeLink')}</Link></div>
      </form>
    </AuthBox>
  );
}

// --- First sign-in by SMS code -----------------------------------------------------------------
export function SmsSignIn() {
  const { t, lang } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const loc = useLocation() as { state?: { mobile?: string } };
  const errText = useErrorText();
  const [mobile, setMobile] = useState(loc.state?.mobile ?? '');
  const [sent, setSent] = useState<{ mobile: string; devCode?: string }>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  if (s.me) return <Navigate to={landingFor(s.me)} replace />;

  const send = async (e?: FormEvent) => {
    e?.preventDefault(); setBusy(true); setErr(undefined);
    try { const r = await api.firstStart(mobile, lang); s.setInboxTo(r.mobile); setSent(r); }
    catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  const verify = async (code: string) => {
    setBusy(true); setErr(undefined);
    try { const r = await api.firstVerify(mobile, code); await s.begin(r.token, r); nav('/setup', { replace: true }); }
    catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };

  return (
    <AuthBox>
      {!sent ? (
        <form className="stack lg" onSubmit={send}>
          <div className="stack"><h1>{t('firstTitle')}</h1><p className="sub">{t('firstSub')}</p></div>
          <Field label={t('mobile')} hint={t('mobileHint')}><input className="ltr" value={mobile} onChange={(e) => setMobile(e.target.value)} inputMode="tel" autoComplete="tel" placeholder="010 1234 5678" /></Field>
          {err && <div className="alertbox">{err}{err.includes('password') || err.includes('مرور') ? <> · <Link to="/signin">{t('signIn')}</Link></> : null}</div>}
          <button className="btn lg block" disabled={busy || !EG_MOBILE.test(cleanMobile(mobile))}>{busy ? t('loading') : t('sendCode')}</button>
          <p className="small soft"><Link to="/signin">{t('signIn')}</Link></p>
        </form>
      ) : (
        <div className="stack lg">
          <div className="stack"><h1>{t('codeTitle')}</h1><p className="sub">{t('codeSub', { to: ltr(sent.mobile) })}</p></div>
          {sent.devCode && <div className="alertbox info">{t('codeDemo', { code: sent.devCode })}</div>}
          <CodeInput onComplete={verify} disabled={busy} />
          {err && <div className="alertbox">{err}</div>}
          <Resend onResend={async () => { await send(); }} />
        </div>
      )}
    </AuthBox>
  );
}

// --- Set-up wizard: password, second step, email -------------------------------------------------
export function Setup() {
  const { t, tk } = useI18n();
  const s = useSession();
  const nav = useNavigate();
  const errText = useErrorText();
  const [pw, setPw] = useState('');
  const [pwCheck, setPwCheck] = useState<{ ok: boolean; code?: string }>();
  const [step, setStep] = useState<Step>('sms_location');
  const [email, setEmail] = useState('');
  const [emailSent, setEmailSent] = useState<{ devCode?: string }>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  useEffect(() => {
    if (pw.length < 3) { setPwCheck(undefined); return; }
    const id = setTimeout(() => api.checkPassword(pw).then(setPwCheck).catch(() => undefined), 250);
    return () => clearTimeout(id);
  }, [pw]);

  if (!s.ready) return <Loading />;
  if (!s.me) return <Navigate to="/signin/sms" replace />;
  if (s.me.scope === 'full') return <Navigate to={landingFor(s.me)} replace />;
  const me = s.me;
  const n = me.needs;

  const act = async (fn: () => Promise<Me | unknown>) => {
    setBusy(true); setErr(undefined);
    try { const r = await fn(); if (r && typeof r === 'object' && 'user' in r) await s.refresh(); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  const finish = () => act(async () => { const r = await api.finishSetup(); const m = await s.begin(r.token, r); nav(landingFor(m), { replace: true }); });

  const done = [!n.password, !n.secondStep, !n.email];
  return (
    <AuthBox>
      <div className="stack"><h1>{t('setupTitle')}</h1><p className="sub">{t('setupSub')}</p></div>
      <ol className="setup-steps">
        <li className={done[0] ? 'done' : 'on'}>
          <h3>1 · {t('setupPassword')}</h3>
          {n.password && (
            <div className="stack">
              <input className="ltr" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" aria-label={t('password')} />
              <span className={`small ${pwCheck?.ok ? 'good' : pwCheck ? 'bad' : 'soft'}`}>{pwCheck ? (pwCheck.ok ? t('pwOk') : tk(`pw_${pwCheck.code}`)) : t('pwRules')}</span>
              <button className="btn" disabled={busy || !pwCheck?.ok} onClick={() => act(() => api.setPassword(pw))}>{t('save')}</button>
            </div>
          )}
        </li>
        <li className={done[1] ? 'done' : !done[0] ? '' : 'on'}>
          <h3>2 · {t('setupSecond')}</h3>
          {n.secondStep && !n.password && (
            <div className="stack">
              {(['passkey', 'sms_location'] as Step[]).map((m) => (
                <label key={m} className={`radio-card${step === m ? ' on' : ''}${m === 'passkey' && !window.isSecureContext ? ' disabled' : ''}`}>
                  <input type="radio" name="step" checked={step === m} disabled={m === 'passkey'} onChange={() => setStep(m)} />
                  <span className="stack" style={{ gap: 2 }}><b>{tk(`m_${m}`)}</b><span className="small soft">{tk(`m_${m}_d`)}</span></span>
                </label>
              ))}
              <button className="btn" disabled={busy} onClick={() => act(() => api.setSecondSteps([step]))}>{t('save')}</button>
            </div>
          )}
        </li>
        <li className={done[2] ? 'done' : !done[1] ? '' : 'on'}>
          <h3>3 · {t('setupEmail')}</h3>
          {n.email && !n.secondStep && !n.password && (
            <div className="stack">
              <p className="small soft">{t('setupEmailSub')}</p>
              {!emailSent ? (
                <div className="row"><input className="ltr grow" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" aria-label={t('contactEmail')} />
                  <button className="btn" disabled={busy || !/^\S+@\S+\.\S+$/.test(email)} onClick={() => act(async () => { const r = await api.setEmail(email); s.setInboxTo(email.toLowerCase()); setEmailSent(r); })}>{t('sendCode')}</button></div>
              ) : (
                <div className="stack">
                  <span className="small">{t('emailCodeSent', { email })}</span>
                  {emailSent.devCode && <div className="alertbox info">{t('codeDemo', { code: emailSent.devCode })}</div>}
                  <CodeInput onComplete={(c) => act(async () => { await api.confirmEmail(c); s.setInboxTo(me.user.mobile); })} disabled={busy} />
                </div>
              )}
            </div>
          )}
        </li>
      </ol>
      {err && <div className="alertbox">{err}</div>}
      <div className="row">
        <button className="btn lg grow" disabled={busy || n.password || n.secondStep} onClick={finish}>{t('finishSetup')}</button>
        {n.email && !n.password && !n.secondStep && <button className="btn lg light" onClick={finish}>{t('skipForNow')}</button>}
      </div>
    </AuthBox>
  );
}

// --- Forgotten password ------------------------------------------------------------------------
export function Forgot() {
  const { t } = useI18n();
  const s = useSession();
  const errText = useErrorText();
  const [mobile, setMobile] = useState('');
  const [sent, setSent] = useState<{ devCode?: string }>();
  const [f, setF] = useState({ code: '', nidLast4: '', dob: '', password: '' });
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const send = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(undefined);
    try { setSent(await api.forgot(mobile)); s.setInboxTo(`+20${cleanMobile(mobile).slice(-10)}`); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  const reset = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(undefined);
    try { await api.reset({ mobile, code: f.code, nidLast4: f.nidLast4, dateOfBirth: f.dob, password: f.password }); setDone(true); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  return (
    <AuthBox>
      <div className="stack"><h1>{t('resetTitle')}</h1><p className="sub">{t('resetSub')}</p></div>
      {done ? <><div className="alertbox ok">{t('resetDone')}</div><Link to="/signin" className="btn lg">{t('signIn')}</Link></> : !sent ? (
        <form className="stack lg" onSubmit={send}>
          <Field label={t('mobile')}><input className="ltr" value={mobile} onChange={(e) => setMobile(e.target.value)} inputMode="tel" /></Field>
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg block" disabled={busy || !EG_MOBILE.test(cleanMobile(mobile))}>{t('sendCode')}</button>
        </form>
      ) : (
        <form className="stack lg" onSubmit={reset}>
          {sent.devCode && <div className="alertbox info">{t('codeDemo', { code: sent.devCode })} · {t('nidLast4')}: 0123 · {t('dob')}: 1985-07-15 (Atlas)</div>}
          <div className="grid2f">
            <Field label={t('verify')}><input className="ltr num" inputMode="numeric" maxLength={6} value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.replace(/\D/g, '') })} /></Field>
            <Field label={t('nidLast4')}><input className="ltr num" inputMode="numeric" maxLength={4} value={f.nidLast4} onChange={(e) => setF({ ...f, nidLast4: e.target.value.replace(/\D/g, '') })} /></Field>
            <Field label={t('dob')}><input className="ltr" type="date" value={f.dob} onChange={(e) => setF({ ...f, dob: e.target.value })} /></Field>
            <Field label={t('newPassword')} hint={t('pwRules')}><input className="ltr" type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" /></Field>
          </div>
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg block" disabled={busy || f.code.length !== 6 || f.nidLast4.length !== 4 || !f.dob || f.password.length < 10}>{t('save')}</button>
        </form>
      )}
    </AuthBox>
  );
}
