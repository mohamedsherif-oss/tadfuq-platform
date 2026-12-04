import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { api, type PublicSettings } from '../../api';
import { useI18n, type TKey } from '../../i18n';
import { landingFor, useSession } from '../../session';
import { useDemo } from '../../components/Demo';
import { DemoRibbon, Field, Icon, LangToggle, Logo, useErrorText } from '../../components/ui';

const NAV: [string, TKey][] = [['/how-it-works', 'navHow'], ['/pricing', 'navPricing'], ['/advisory', 'navAdvisory'], ['/faq', 'navFaq'], ['/security', 'navSecurity'], ['/contact', 'navAbout']];

export function SiteShell({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const s = useSession();
  const [open, setOpen] = useState(false);
  return (
    <div className="public">
      <DemoRibbon />
      <header className="topbar">
        <Logo />
        <nav className={`site-nav${open ? ' open' : ''}`} aria-label="Website">
          {NAV.map(([to, k]) => <NavLink key={to} to={to} onClick={() => setOpen(false)}>{t(k)}</NavLink>)}
        </nav>
        <div className="row" style={{ gap: 8 }}>
          <LangToggle />
          {s.me ? <Link className="btn sm" to={landingFor(s.me)}>{s.me.sme?.legalName ?? t('pHome')}</Link> : (
            <>
              <Link className="btn sm ghost hide-s" to="/signin">{t('signIn')}</Link>
              <Link className="btn sm" to="/signin/sms">{t('getStarted')}</Link>
            </>
          )}
          <button className="btn sm light menu-btn" aria-label="Menu" onClick={() => setOpen(!open)}>☰</button>
        </div>
      </header>
      {children}
      <footer className="foot">
        <div className="foot-in">
          <div className="stack" style={{ gap: 8 }}><Logo /><span>{t('footer')}</span></div>
          <div className="foot-links">
            {NAV.map(([to, k]) => <Link key={to} to={to}>{t(k)}</Link>)}
            <Link to="/complaints">{t('navComplaints')}</Link>
            <Link to="/legal">{t('navLegal')}</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}

function Page({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <SiteShell>
      <section className="section">
        <div className="section-in narrow">
          <div className="stack"><h1>{title}</h1>{sub && <p className="sub">{sub}</p>}</div>
          {children}
        </div>
      </section>
    </SiteShell>
  );
}

const usePublic = () => {
  const [s, setS] = useState<PublicSettings>();
  useEffect(() => { api.settings().then(setS).catch(() => undefined); }, []);
  return s;
};

// --- Home -------------------------------------------------------------------------
export function Home() {
  const { t } = useI18n();
  const demo = useDemo();
  return (
    <SiteShell>
      <section className="hero">
        <div className="hero-in">
          <div>
            <h1>{t('heroTitle')}</h1>
            <p className="sub">{t('heroSub')}</p>
            <div className="row" style={{ marginTop: 26 }}>
              <Link to="/signin/sms" className="btn lg">{t('heroCta')}</Link>
              {demo.enabled && <button className="btn lg ghost" onClick={demo.open}>{t('heroDemo')}</button>}
            </div>
            <p className="note">{t('heroNote')}</p>
          </div>
          <div className="hero-card" aria-hidden="true"><MiniForecast /></div>
        </div>
      </section>
      <section className="section">
        <div className="section-in">
          <div className="steps3">
            {([['homePoint1', 'homePoint1Text'], ['homePoint2', 'homePoint2Text'], ['homePoint3', 'homePoint3Text']] as [TKey, TKey][]).map(([a, b]) => (
              <div className="step3" key={a}><span className="big-num">{t(a)}</span><p className="soft">{t(b)}</p></div>
            ))}
          </div>
        </div>
      </section>
      <section className="section alt">
        <div className="section-in">
          <h2 className="h2l">{t('homeModelsTitle')}</h2>
          <div className="grid2f">
            <div className="card stack"><h3>{t('modelAdvanceTitle')}</h3><p className="soft">{t('modelAdvanceText')}</p></div>
            <div className="card stack"><h3>{t('modelFactoringTitle')}</h3><p className="soft">{t('modelFactoringText')}</p></div>
          </div>
          <p className="soft">{t('modelChosen')}</p>
        </div>
      </section>
      <section className="section">
        <div className="section-in">
          <div className="grid2" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 40, alignItems: 'center' }}>
            <div className="stack lg"><h2 className="h2l">{t('homeForecastTitle')}</h2><p className="soft">{t('homeForecastText')}</p>
              <div className="row"><Link to="/how-it-works" className="btn ghost">{t('navHow')}</Link><Link to="/pricing" className="btn light">{t('navPricing')}</Link></div></div>
            <div className="card"><MiniForecast /></div>
          </div>
        </div>
      </section>
    </SiteShell>
  );
}

function MiniForecast() {
  const { t, money } = useI18n();
  const pts = [62, 60, 64, 58, 55, 48, 40, 30, 22, 18, 24, 34, 46, 58, 66, 70, 64, 52, 44, 50, 60, 72, 80, 84];
  const x = (i: number) => 10 + i * (380 / (pts.length - 1));
  const y = (v: number) => 170 - v * 1.8;
  const line = pts.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v)}`).join('');
  const band = `${pts.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v + 10)}`).join('')}${[...pts].reverse().map((v, j) => `L${x(pts.length - 1 - j)},${y(v - 10)}`).join('')}Z`;
  return (
    <div className="stack">
      <div className="row between"><b>{t('cfTitle')}</b><span className="pill p-red">{t('legendGap')}</span></div>
      <svg viewBox="0 0 400 180" style={{ width: '100%', direction: 'ltr' }}>
        <rect x={x(6)} y="0" width={x(12) - x(6)} height="175" fill="#fdecea" />
        <path d={band} fill="#d6e4f5" />
        <line x1="10" x2="390" y1={y(36)} y2={y(36)} stroke="#c8362b" strokeDasharray="6 5" />
        <path d={line} fill="none" stroke="#1F5FA8" strokeWidth="3" />
      </svg>
      <div className="alertbox small" style={{ color: 'var(--ink)' }}><b style={{ color: 'var(--red)' }}>{t('legendGap')}: {money(260_000)}</b> · INV-2026-101 → {money(387_000)}</div>
    </div>
  );
}

// --- How it works -----------------------------------------------------------------------
export function HowItWorks() {
  const { t } = useI18n();
  return (
    <Page title={t('howTitle')}>
      <ol className="how">
        {([1, 2, 3, 4, 5] as const).map((n) => (
          <li key={n}><span className="n">{n}</span><div><h3>{t(`how${n}` as TKey)}</h3><p className="soft">{t(`how${n}Text` as TKey)}</p></div></li>
        ))}
      </ol>
      <div className="grid2f">
        <div className="card stack"><h3>{t('whoTitle')}</h3>{(['who1', 'who2', 'who3'] as TKey[]).map((k) => <div className="feat" key={k}><Icon.tick /><span>{t(k)}</span></div>)}</div>
        <div className="card stack"><h3>{t('docsTitle')}</h3>{(['docs1', 'docs2', 'docs3', 'docs4'] as TKey[]).map((k) => <div className="feat" key={k}><Icon.tick /><span>{t(k)}</span></div>)}</div>
      </div>
      <Link to="/signin/sms" className="btn lg" style={{ alignSelf: 'flex-start' }}>{t('getStarted')}</Link>
    </Page>
  );
}

// --- Pricing ------------------------------------------------------------------------------
export function Pricing() {
  const { t, money, pct, num } = useI18n();
  const s = usePublic();
  const [amount, setAmount] = useState('100000');
  const [term, setTerm] = useState(60);
  const rate = s?.advanceRateBps ?? 9_000, fee = s?.monthlyFeeBps ?? 250;
  const total = Math.max(0, Number(amount.replace(/\D/g, '')) || 0);
  const advance = Math.round((total * rate) / 10_000);
  const feeFor = (d: number) => Math.round((advance * fee * d) / (10_000 * 30) * 100) / 100;
  const early = Math.max(1, Math.round(term / 2));
  return (
    <Page title={t('pricingTitle')} sub={t('pricingSub')}>
      <div className="grid2" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)' }}>
        <div className="card stack lg">
          <h2>{t('calcTitle')}</h2>
          <Field label={t('calcInvoice')}><input className="ltr num" inputMode="numeric" value={num(total)} onChange={(e) => setAmount(e.target.value)} /></Field>
          <Field label={t('calcTerm')}>
            <div className="seg" role="radiogroup">
              {(s?.termsDays ?? [30, 45, 60, 90]).map((d) => <button key={d} type="button" role="radio" aria-checked={term === d} className={term === d ? 'on' : ''} onClick={() => setTerm(d)}>{d} {t('days')}</button>)}
            </div>
          </Field>
          <p className="small soft">{t('calcRate', { rate: pct(rate), fee: pct(fee) })}</p>
        </div>
        <div className="card stack">
          <div className="line"><span>{t('calcReceive')}</span><b className="good num">{money(advance)}</b></div>
          <div className="line"><span>{t('calcFee')}</span><b>{money(feeFor(term))}</b></div>
          <div className="line total"><span>{t('calcRepay')} <span className="soft small">{t('calcOn', { d: term })}</span></span><b className="num">{money(advance + feeFor(term))}</b></div>
          <div className="alertbox ok small">{t('calcEarly', { d: early, fee: money(feeFor(early)), save: money(feeFor(term) - feeFor(early)) })}</div>
          <p className="small soft">{t('calcNote')}</p>
        </div>
      </div>
    </Page>
  );
}

// --- FAQ, security, about ------------------------------------------------------------------
export function Faq() {
  const { t } = useI18n();
  return (
    <Page title={t('faqTitle')}>
      <div className="stack">
        {([1, 2, 3, 4, 5, 6] as const).map((n) => (
          <details key={n} className="card faq"><summary><b>{t(`faq${n}q` as TKey)}</b></summary><p className="soft" style={{ marginTop: 10 }}>{t(`faq${n}a` as TKey)}</p></details>
        ))}
      </div>
    </Page>
  );
}

export function Security() {
  const { t } = useI18n();
  const icons = [Icon.cash, Icon.lock, Icon.pin, Icon.list, Icon.users];
  return (
    <Page title={t('secTitle')}>
      <div className="grid2f">
        {([1, 2, 3, 4, 5] as const).map((n, i) => {
          const I = icons[i];
          return <div key={n} className="card stack"><span className="icon-badge"><I /></span><h3>{t(`sec${n}` as TKey)}</h3><p className="soft">{t(`sec${n}t` as TKey)}</p></div>;
        })}
      </div>
      <div className="alertbox warn">{t('secWarn')}</div>
    </Page>
  );
}

export function About() {
  const { t } = useI18n();
  const errText = useErrorText();
  const [f, setF] = useState({ name: '', email: '', mobile: '', company: '', message: '' });
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState<string>();
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(undefined);
    try { await api.contact({ ...f, email: f.email || undefined, mobile: f.mobile || undefined }); setSent(true); } catch (x) { setErr(errText(x)); }
  };
  return (
    <Page title={t('aboutTitle')} sub={t('aboutText')}>
      <div className="grid2" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.2fr)' }}>
        <div className="card stack">
          <h3>{t('contactTitle')}</h3>
          <div className="line"><span>{t('call')}</span><b className="num" dir="ltr">+20 2 0000 0000</b></div>
          <div className="line"><span>WhatsApp</span><b className="num" dir="ltr">+20 100 000 0000</b></div>
          <div className="line"><span>{t('contactEmail')}</span><b dir="ltr">hello@tadfuq.example</b></div>
          <p className="small soft">{t('contactHours')}</p>
        </div>
        <form className="card stack" onSubmit={submit}>
          {sent ? <div className="alertbox ok">{t('contactSent')}</div> : (
            <>
              <div className="grid2f">
                <Field label={t('contactName')}><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></Field>
                <Field label={`${t('contactCompany')} (${t('optional')})`}><input value={f.company} onChange={(e) => setF({ ...f, company: e.target.value })} /></Field>
                <Field label={t('contactEmail')}><input className="ltr" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
                <Field label={t('contactMobile')}><input className="ltr" inputMode="tel" value={f.mobile} onChange={(e) => setF({ ...f, mobile: e.target.value })} /></Field>
              </div>
              <Field label={t('contactMessage')}><textarea rows={4} value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} required /></Field>
              {err && <div className="alertbox">{err}</div>}
              <button className="btn" disabled={!f.name || f.message.length < 5 || (!f.email && !f.mobile)}>{t('send')}</button>
            </>
          )}
        </form>
      </div>
    </Page>
  );
}

// --- Advisory (website) ----------------------------------------------------------------------
export function AdvisoryCatalogue({ onRequest, catalogue, retainer }: { onRequest?: (plan: string, services: string[]) => void; catalogue: { id: string; fromEgp?: number }[]; retainer: number }) {
  const { t, tk, money } = useI18n();
  return (
    <div className="stack lg">
      <div className="adv-grid">
        {catalogue.map((c) => (
          <div key={c.id} className="card stack">
            <h3>{tk(`adv_${c.id}`)}</h3>
            <p className="soft small">{tk(`adv_${c.id}_d`)}</p>
            <div className="row between" style={{ marginTop: 'auto' }}>
              <span className="pill p-blue">{c.fromEgp ? t('advFrom', { amount: money(c.fromEgp) }) : t('advOnRequest')}</span>
              {onRequest && <button className="btn sm ghost" onClick={() => onRequest('per_engagement', [c.id])}>{t('advRequest')}</button>}
            </div>
          </div>
        ))}
      </div>
      <div className="card row between">
        <div className="stack" style={{ gap: 4 }}><h3>{t('advRetainer')}</h3><span className="soft">{t('advRetainerText', { amount: money(retainer) })}</span></div>
        {onRequest && <button className="btn" onClick={() => onRequest('retainer', [])}>{t('advRequest')}</button>}
      </div>
    </div>
  );
}

export function AdvisoryForm({ plan, services, onSubmit, withContact, catalogue }: { plan: string; services: string[]; withContact?: boolean; catalogue: { id: string }[];
  onSubmit: (b: { plan: string; services: string[]; message: string; contact?: { name: string; email?: string; mobile?: string; company?: string } }) => Promise<string> }) {
  const { t, tk } = useI18n();
  const errText = useErrorText();
  const [p, setP] = useState(plan);
  const [sv, setSv] = useState<string[]>(services);
  const [msg, setMsg] = useState('');
  const [c, setC] = useState({ name: '', email: '', mobile: '', company: '' });
  const [done, setDone] = useState<string>();
  const [err, setErr] = useState<string>();
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(undefined);
    try { setDone(await onSubmit({ plan: p, services: sv, message: msg, contact: withContact ? { ...c, email: c.email || undefined, mobile: c.mobile || undefined } : undefined })); } catch (x) { setErr(errText(x)); }
  };
  if (done) return <div className="alertbox ok">{t('advSent', { ref: done })}</div>;
  return (
    <form className="stack" onSubmit={submit}>
      <div className="seg">
        {(['per_engagement', 'retainer'] as const).map((x) => <button key={x} type="button" className={p === x ? 'on' : ''} onClick={() => setP(x)}>{t(x === 'retainer' ? 'advRetainer' : 'advPerEngagement')}</button>)}
      </div>
      {p === 'per_engagement' && (
        <div className="stack" style={{ gap: 8 }}>
          {catalogue.map((x) => <label key={x.id} className="check"><input type="checkbox" checked={sv.includes(x.id)} onChange={(e) => setSv(e.target.checked ? [...sv, x.id] : sv.filter((y) => y !== x.id))} />{tk(`adv_${x.id}`)}</label>)}
        </div>
      )}
      {withContact && (
        <div className="grid2f">
          <Field label={t('contactName')}><input value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} /></Field>
          <Field label={`${t('contactCompany')} (${t('optional')})`}><input value={c.company} onChange={(e) => setC({ ...c, company: e.target.value })} /></Field>
          <Field label={t('contactEmail')}><input className="ltr" value={c.email} onChange={(e) => setC({ ...c, email: e.target.value })} /></Field>
          <Field label={t('contactMobile')}><input className="ltr" value={c.mobile} onChange={(e) => setC({ ...c, mobile: e.target.value })} /></Field>
        </div>
      )}
      <Field label={t('advMessage')}><textarea rows={3} value={msg} onChange={(e) => setMsg(e.target.value)} /></Field>
      {err && <div className="alertbox">{err}</div>}
      <button className="btn" disabled={(p === 'per_engagement' && !sv.length) || (withContact && (!c.name || (!c.email && !c.mobile)))}>{withContact ? t('advEnquiry') : t('advRequest')}</button>
    </form>
  );
}

export function AdvisoryPage() {
  const { t } = useI18n();
  const s = usePublic();
  const [form, setForm] = useState<{ plan: string; services: string[] }>();
  if (!s) return <Page title={t('advTitle')} sub={t('advSub')}><span /></Page>;
  return (
    <Page title={t('advTitle')} sub={t('advSub')}>
      <AdvisoryCatalogue catalogue={s.advisory.catalogue} retainer={s.advisory.retainerEgp} onRequest={(plan, services) => setForm({ plan, services })} />
      {form && (
        <div className="card stack" id="enquiry">
          <h2>{t('advEnquiry')}</h2>
          <AdvisoryForm withContact catalogue={s.advisory.catalogue} plan={form.plan} services={form.services}
            onSubmit={async (b) => (await api.publicAdvisory({ contact: b.contact!, plan: b.plan, services: b.services, message: b.message })).ref} />
        </div>
      )}
    </Page>
  );
}

// --- Complaints (no account needed) and legal ----------------------------------------------------
export const CATEGORIES = ['fees', 'payout_delay', 'repayment_collection', 'customer_service', 'personal_data', 'staff_conduct', 'app_website', 'other'];

export function FraNote({ fra }: { fra?: { name: string; website: string } }) {
  const { t } = useI18n();
  const name = fra?.name ?? 'Financial Regulatory Authority (FRA)';
  const [a, b] = t('cmpFra', { fra: '§' }).split('§');
  return <p className="small soft">{a}<a href={fra?.website ?? 'https://fra.gov.eg'} target="_blank" rel="noreferrer">{name}</a>{b}</p>;
}

export function PublicComplaint() {
  const { t, tk, date } = useI18n();
  const errText = useErrorText();
  const [f, setF] = useState({ name: '', email: '', mobile: '', category: 'other', subject: '', text: '' });
  const [r, setR] = useState<{ ref: string; firstReplyDue: string; answerDue: string; fra: { name: string; website: string } }>();
  const [err, setErr] = useState<string>();
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(undefined);
    try { setR(await api.publicComplaint({ contact: { name: f.name, email: f.email || undefined, mobile: f.mobile || undefined }, category: f.category, subject: f.subject, text: f.text })); } catch (x) { setErr(errText(x)); }
  };
  return (
    <Page title={t('cmpTitle')} sub={t('cmpSub')}>
      {r ? (
        <div className="card stack">
          <div className="alertbox ok"><b>{t('cmpReceived', { ref: r.ref })}</b><br />{t('cmpDates', { first: date(r.firstReplyDue), answer: date(r.answerDue) })}</div>
          <FraNote fra={r.fra} />
        </div>
      ) : (
        <form className="card stack" onSubmit={submit}>
          <div className="grid2f">
            <Field label={t('contactName')}><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
            <Field label={t('cmpCategory')}><select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{CATEGORIES.map((c) => <option key={c} value={c}>{tk(`cmp_${c}`)}</option>)}</select></Field>
            <Field label={t('contactEmail')}><input className="ltr" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
            <Field label={t('contactMobile')}><input className="ltr" value={f.mobile} onChange={(e) => setF({ ...f, mobile: e.target.value })} /></Field>
          </div>
          <Field label={t('cmpSubject')}><input value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></Field>
          <Field label={t('cmpWhat')}><textarea rows={5} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} /></Field>
          {err && <div className="alertbox">{err}</div>}
          <button className="btn" disabled={!f.name || (!f.email && !f.mobile) || f.subject.length < 3 || f.text.length < 10}>{t('send')}</button>
          <FraNote />
        </form>
      )}
    </Page>
  );
}

export function Legal() {
  const { t } = useI18n();
  return (
    <Page title={t('legalTitle')}>
      {([['legalTerms', 'legalTermsText'], ['legalPrivacy', 'legalPrivacyText'], ['legalAgreement', 'legalAgreementText']] as [TKey, TKey][]).map(([h, b]) => (
        <div key={h} className="card stack"><h2>{t(h)}</h2><p>{t(b)}</p></div>
      ))}
    </Page>
  );
}
