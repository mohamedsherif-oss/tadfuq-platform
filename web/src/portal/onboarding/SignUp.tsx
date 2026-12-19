import { useMemo, useState } from 'react';
import { ApiContext, anonymousApi } from '../../shared/api';
import { LanguageToggle, useI18n } from '../../shared/i18n';
import { Centered, Logo } from '../../shared/shell';
import { Button, Card, ErrorBanner, Field, Notice, useAction } from '../../shared/ui';

/** Before sign-in: the welcome page (sign in or create an account). */
export function Welcome({ onSignIn }: { onSignIn: () => void }) {
  const { t } = useI18n();
  return (
    <Centered>
      <div className="card signin welcome">
        <div className="brand big"><Logo /> <span>{t('app.name')}</span></div>
        <h1>{t('welcome.title')}</h1>
        <p className="muted">{t('welcome.explain')}</p>
        <div className="persona-list">
          <Button onClick={onSignIn}>{t('welcome.signIn')}</Button>
          <a className="btn secondary" href="/signup">{t('welcome.create')}</a>
        </div>
        <div className="actions"><LanguageToggle /></div>
      </div>
    </Centered>
  );
}

/** Creating a customer account: mobile number, the code we text, then name, e-mail and password. */
export function SignUp() {
  const api = useMemo(() => anonymousApi(), []);
  return <ApiContext.Provider value={api}><SignUpForm api={api} /></ApiContext.Provider>;
}

function SignUpForm({ api }: { api: ReturnType<typeof anonymousApi> }) {
  const { t, lang } = useI18n();
  const act = useAction();
  const [step, setStep] = useState<'phone' | 'details' | 'done'>('phone');
  const [phone, setPhone] = useState('+20');
  const [f, setF] = useState({ code: '', fullName: '', email: '', password: '', confirm: '' });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const normalized = phone.replace(/[\s-]/g, '');
  return (
    <Centered>
      <Card title={t('signup.title')} className="signin">
        <ErrorBanner error={act.error} />
        <Notice text={act.notice} tone="info" />
        {step === 'phone' && (
          <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
            await api.post('/signup/start', { phone: normalized, lang }); setStep('details');
          }, t('signup.codeSent')); }}>
            <p className="muted">{t('signup.explain')}</p>
            <Field label={t('signup.phone')} hint={t('signup.phoneHint')}>{(id) => <input id={id} type="tel" dir="ltr" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required />}</Field>
            <div className="actions"><Button type="submit" busy={act.busy}>{t('signup.sendCode')}</Button></div>
          </form>
        )}
        {step === 'details' && (
          <form onSubmit={(e) => { e.preventDefault(); void act.run(async () => {
            if (f.password !== f.confirm) throw new Error(t('signup.mismatch'));
            await api.post('/signup/complete', { phone: normalized, code: f.code.trim(), password: f.password, fullName: f.fullName.trim(), email: f.email.trim() || undefined, lang });
            setStep('done');
          }); }}>
            <Field label={t('stepup.code')}>{(id) => <input id={id} inputMode="numeric" autoComplete="one-time-code" dir="ltr" value={f.code} onChange={set('code')} required />}</Field>
            <Field label={t('signup.fullName')}>{(id) => <input id={id} autoComplete="name" value={f.fullName} onChange={set('fullName')} required minLength={3} />}</Field>
            <Field label={t('signup.email')}>{(id) => <input id={id} type="email" dir="ltr" autoComplete="email" value={f.email} onChange={set('email')} />}</Field>
            <Field label={t('signup.password')} hint={t('signup.passwordHint')}>{(id) => <input id={id} type="password" autoComplete="new-password" value={f.password} onChange={set('password')} required minLength={10} />}</Field>
            <Field label={t('signup.confirm')}>{(id) => <input id={id} type="password" autoComplete="new-password" value={f.confirm} onChange={set('confirm')} required />}</Field>
            <div className="actions">
              <Button type="submit" busy={act.busy}>{t('signup.create')}</Button>
              <Button variant="ghost" onClick={() => setStep('phone')}>{t('signup.changePhone')}</Button>
            </div>
          </form>
        )}
        {step === 'done' && (
          <>
            <Notice text={t('signup.done')} />
            <div className="actions"><a className="btn primary" href="/">{t('welcome.signIn')}</a></div>
          </>
        )}
        <div className="actions"><a href="/">{t('signup.haveAccount')}</a><LanguageToggle /></div>
      </Card>
    </Centered>
  );
}
