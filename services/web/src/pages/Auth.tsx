import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useI18n } from '../i18n';
import { nextOnboardingPath, useSession } from '../session';
import { Field, Stepper, useErrorText } from '../components/ui';
import { PublicShell } from './Public';

const EG_MOBILE = /^(?:\+?20|0020|0)?1[0125]\d{8}$/;

export function Register() {
  const { t } = useI18n();
  const nav = useNavigate();
  const errText = useErrorText();
  const [f, setF] = useState({ fullName: '', mobile: '', email: '', password: '', terms: false });
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: k === 'terms' ? e.target.checked : e.target.value });

  const errors = {
    fullName: f.fullName.trim().split(/\s+/).length < 2 ? t('required') : undefined,
    mobile: !EG_MOBILE.test(f.mobile.replace(/[\s-]/g, '')) ? t('mobileHint') : undefined,
    email: !/^\S+@\S+\.\S+$/.test(f.email) ? t('required') : undefined,
    password: f.password.length < 8 ? t('passwordHint') : undefined,
  };
  const valid = !Object.values(errors).some(Boolean) && f.terms;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!valid) return;
    setBusy(true); setErr(undefined);
    try {
      const r = await api.register({ fullName: f.fullName, mobile: f.mobile, email: f.email, password: f.password });
      nav('/verify', { state: { userId: r.userId, mobile: r.mobile, devCode: r.devCode } });
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };

  return (
    <PublicShell minimal>
      <div className="auth">
        <form className="auth-box" onSubmit={submit} noValidate>
          <Stepper step={0} />
          <div className="stack">
            <h1>{t('regTitle')}</h1>
            <p className="sub">{t('regSub')}</p>
          </div>
          <Field label={t('fullName')} error={touched ? errors.fullName : undefined}>
            <input value={f.fullName} onChange={set('fullName')} autoComplete="name" aria-invalid={touched && !!errors.fullName} />
          </Field>
          <Field label={t('mobile')} hint={t('mobileHint')} error={touched ? errors.mobile : undefined}>
            <input className="ltr" value={f.mobile} onChange={set('mobile')} inputMode="tel" autoComplete="tel" placeholder="010 1234 5678" aria-invalid={touched && !!errors.mobile} />
          </Field>
          <Field label={t('email')} error={touched ? errors.email : undefined}>
            <input className="ltr" type="email" value={f.email} onChange={set('email')} autoComplete="email" aria-invalid={touched && !!errors.email} />
          </Field>
          <Field label={t('password')} hint={t('passwordHint')} error={touched ? errors.password : undefined}>
            <input className="ltr" type="password" value={f.password} onChange={set('password')} autoComplete="new-password" aria-invalid={touched && !!errors.password} />
          </Field>
          <label className="check"><input type="checkbox" checked={f.terms} onChange={set('terms')} /><span>{t('terms')}</span></label>
          {touched && !f.terms && <span className="small bad">{t('required')}</span>}
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg block" disabled={busy}>{busy ? t('loading') : t('continue')}</button>
          <p className="soft small">{t('haveAccount')} <Link to="/login">{t('signIn')}</Link></p>
        </form>
      </div>
    </PublicShell>
  );
}

export function VerifyOtp() {
  const { t } = useI18n();
  const nav = useNavigate();
  const loc = useLocation() as { state?: { userId: string; mobile: string; devCode?: string } };
  const s = useSession();
  const errText = useErrorText();
  const [digits, setDigits] = useState(['', '', '', '', '', '']);
  const [devCode, setDevCode] = useState(loc.state?.devCode);
  const [wait, setWait] = useState(45);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const boxes = useRef<(HTMLInputElement | null)[]>([]);

  useEffect(() => { if (!loc.state) nav('/register', { replace: true }); }, [loc.state, nav]);
  useEffect(() => { boxes.current[0]?.focus(); }, []);
  useEffect(() => { if (wait <= 0) return; const id = setTimeout(() => setWait(wait - 1), 1000); return () => clearTimeout(id); }, [wait]);
  if (!loc.state) return null;
  const { userId, mobile } = loc.state;

  const verify = async (code: string) => {
    setBusy(true); setErr(undefined);
    try {
      const r = await api.verifyOtp(userId, code);
      await s.signIn(r.token, r.user);
      nav('/onboarding/company', { replace: true });
    } catch (e) {
      setErr(errText(e)); setDigits(['', '', '', '', '', '']); boxes.current[0]?.focus();
    } finally { setBusy(false); }
  };

  const onDigit = (i: number, v: string) => {
    const clean = v.replace(/\D/g, '');
    const next = [...digits];
    if (clean.length > 1) { clean.slice(0, 6).split('').forEach((c, j) => { if (i + j < 6) next[i + j] = c; }); }
    else next[i] = clean;
    setDigits(next);
    const firstEmpty = next.findIndex((d) => !d);
    if (firstEmpty === -1) { void verify(next.join('')); } else if (clean) boxes.current[Math.min(firstEmpty, 5)]?.focus();
  };

  const resend = async () => {
    try { const r = await api.resendOtp(userId); setDevCode(r.devCode); setWait(45); } catch (e) { setErr(errText(e)); }
  };

  const shown = `${mobile.slice(0, 3)} ${mobile.slice(3, 6)} *** ${mobile.slice(-3)}`;
  return (
    <PublicShell minimal>
      <div className="auth">
        <form className="auth-box" onSubmit={(e) => { e.preventDefault(); if (digits.every(Boolean)) void verify(digits.join('')); }}>
          <Stepper step={0} />
          <div className="stack">
            <h1>{t('otpTitle')}</h1>
            <p className="sub">{t('otpSub', { mobile: '⁦' + shown + '⁩' })}</p>
          </div>
          {devCode && <div className="alertbox info">{t('otpDemo', { code: devCode })}</div>}
          <div className="otp">
            {digits.map((d, i) => (
              <input key={i} ref={(el) => { boxes.current[i] = el; }} value={d} inputMode="numeric" autoComplete={i === 0 ? 'one-time-code' : 'off'}
                aria-label={`Digit ${i + 1}`} maxLength={6} onChange={(e) => onDigit(i, e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Backspace' && !d && i > 0) boxes.current[i - 1]?.focus(); }} />
            ))}
          </div>
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg block" disabled={busy || !digits.every(Boolean)}>{busy ? t('loading') : t('otpVerify')}</button>
          <div className="row" style={{ justifyContent: 'center' }}>
            {wait > 0 ? <span className="soft small">{t('otpResendIn', { s: wait })}</span>
              : <button type="button" className="btn link" onClick={resend}>{t('otpResend')}</button>}
          </div>
        </form>
      </div>
    </PublicShell>
  );
}

export function Login() {
  const { t } = useI18n();
  const nav = useNavigate();
  const s = useSession();
  const errText = useErrorText();
  const [id, setId] = useState('');
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(undefined);
    try {
      const r = await api.login(id, pw);
      await s.signIn(r.token, r.user);
      const me = await api.me();
      nav(nextOnboardingPath(me.sme), { replace: true });
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };

  return (
    <PublicShell minimal>
      <div className="auth">
        <form className="auth-box" onSubmit={submit}>
          <div className="stack">
            <h1>{t('loginTitle')}</h1>
            <p className="sub">{t('loginSub')}</p>
          </div>
          <Field label={t('identifier')}><input className="ltr" value={id} onChange={(e) => setId(e.target.value)} autoComplete="username" /></Field>
          <Field label={t('password')}><input className="ltr" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" /></Field>
          {err && <div className="alertbox">{err}</div>}
          <button className="btn lg block" disabled={busy || !id || !pw}>{busy ? t('loading') : t('signIn')}</button>
          <p className="soft small">{t('noAccount')} <Link to="/register">{t('getStarted')}</Link></p>
        </form>
      </div>
    </PublicShell>
  );
}
