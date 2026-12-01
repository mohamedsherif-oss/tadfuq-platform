import { useState } from 'react';
import { api } from '../../api';
import { useI18n, type TKey } from '../../i18n';
import { formatIban } from '../../lib';
import { loadCashSettings, saveCashSettings, useSession, type CashSettings } from '../../session';
import { Field, Loading, useErrorText, useToast } from '../../components/ui';
import { defaultCash } from './Dashboard';
import { PageTop, useLoad } from './Layout';

const ACTIONS: Record<string, [string, string]> = {
  'user.registered': ['Account created', 'تم إنشاء الحساب'],
  'user.mobile_verified': ['Mobile number verified', 'تم التحقق من رقم الموبايل'],
  'user.signed_in': ['Signed in', 'تسجيل دخول'],
  'sme.onboarded': ['Company registered', 'تم تسجيل الشركة'],
  'kyc.started': ['Identity check started', 'بدء التحقق من الهوية'],
  'kyc.image_submitted': ['Identity photo submitted', 'تم إرسال صورة للتحقق'],
  'kyc.completed': ['Identity check completed', 'اكتمل التحقق من الهوية'],
  'sme.kyc_updated': ['Identity status updated', 'تحديث حالة الهوية'],
  'sme.eta_connected': ['ETA account connected', 'تم ربط حساب منظومة الضرائب'],
  'invoices.synced': ['E-invoices synced from the ETA', 'مزامنة الفواتير من منظومة الضرائب'],
  'invoice.paid': ['Invoice marked paid', 'تسجيل سداد فاتورة'],
  'bank.reconciled': ['Bank payments matched', 'مطابقة المدفوعات البنكية'],
  'credit.assessed': ['Invoice assessed by the credit engine', 'تقييم فاتورة بمحرك الائتمان'],
  'factoring.offered': ['Financing offer created', 'إنشاء عرض تمويل'],
  'factoring.disbursed': ['Financing paid out', 'صرف التمويل'],
  'factoring.settled': ['Financing settled', 'تسوية التمويل'],
  'supplier.added': ['Supplier added', 'إضافة مورد'],
  'supplier_payment.created': ['Supplier payment created', 'إنشاء دفعة لمورد'],
  'supplier_payment.approved': ['Supplier payment approved', 'اعتماد دفعة لمورد'],
  'supplier_payment.submitted': ['Supplier payment sent to the bank', 'إرسال دفعة المورد للبنك'],
  'supplier_finance.approved': ['Supplier finance approved', 'الموافقة على تمويل المورد'],
};

export function Activity() {
  const { t, lang, date } = useI18n();
  const s = useSession();
  const errText = useErrorText();
  const a = useLoad(() => api.activity(s.sme!.id), [s.sme!.id]);
  if (a.loading && !a.data) return <Loading />;
  if (!a.data) return <div className="alertbox">{errText(a.error)}</div>;
  return (
    <>
      <PageTop title={t('actTitle')} sub={t('actSub')} />
      <div className="card">
        {a.data.length === 0 ? <div className="empty">{t('actEmpty')}</div> : (
          <ul className="timeline">
            {a.data.map((e, i) => (
              <li key={i}>
                <time>{date(e.at, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
                <span><b>{ACTIONS[e.action]?.[lang === 'ar' ? 1 : 0] ?? e.action}</b></span>
                <span />
                <code style={{ direction: 'ltr', unicodeBidi: 'isolate' }}>{e.actor} · {e.action}{detail(e.details)}</code>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function detail(d: Record<string, unknown>) {
  const keep = ['status', 'grade', 'created', 'matched', 'side', 'eligible', 'mode'];
  const parts = keep.filter((k) => d[k] !== undefined && d[k] !== null).map((k) => `${k}=${String(d[k])}`);
  return parts.length ? ` · ${parts.join(' ')}` : '';
}

export function Settings() {
  const { t, money, date } = useI18n();
  const s = useSession();
  const toast = useToast();
  const sme = s.sme!;
  const [cash, setCash] = useState<CashSettings>(() => loadCashSettings(sme.id, defaultCash(t('defaultSalaries'))));
  const bal = useLoad(() => api.balance(sme.id).catch(() => undefined), [sme.id]);

  const kycPill = sme.kycStatus === 'verified' ? 'p-green' : sme.kycStatus === 'rejected' ? 'p-red' : 'p-amber';
  const setRec = (i: number, k: 'name' | 'amount' | 'day_of_month', v: string) =>
    setCash({ ...cash, recurring: cash.recurring.map((r, j) => (j === i ? { ...r, [k]: k === 'name' ? v : Math.max(0, Number(v.replace(/\D/g, ''))) } : r)) });

  return (
    <>
      <PageTop title={t('setTitle')} />
      <div className="grid2" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)' }}>
        <div className="stack">
          <div className="card stack">
            <h3>{t('setCompany')}</h3>
            <div className="line"><span>{t('legalName')}</span><b>{sme.legalName}</b></div>
            <div className="line"><span>{t('taxNo')}</span><b className="num">{sme.taxRegistrationNo}</b></div>
            {sme.commercialRegistryNo && <div className="line"><span>{t('crNo')}</span><b className="num">{sme.commercialRegistryNo}</b></div>}
            <div className="line"><span>{t('iban')}</span><b className="num" style={{ direction: 'ltr' }}>{formatIban(sme.payoutIban ?? '')}</b></div>
            {s.user?.email && <div className="line"><span>{t('email')}</span><b>{s.user.email}</b></div>}
          </div>
          <div className="card stack">
            <h3>{t('setConnections')}</h3>
            <div className="line"><span>{t('kycStatus')}</span><span className={`pill ${kycPill}`}>{t(`kyc_${sme.kycStatus}` as TKey)}</span></div>
            <div className="line"><span>{t('etaBox')}</span><span className={`pill ${sme.etaConnected ? 'p-green' : 'p-grey'}`}>{t(sme.etaConnected ? 'connected' : 'notConnected')}</span></div>
            {sme.etaOnboardedOn && <div className="line"><span className="soft small">ETA</span><span className="small">{date(sme.etaOnboardedOn)}</span></div>}
            <div className="line"><span>{t('openingBalance')}</span><b>{bal.data ? money(bal.data.balance) : '–'}</b></div>
          </div>
        </div>
        <div className="card stack">
          <h3>{t('setCash')}</h3>
          <p className="soft small">{t('setCashSub')}</p>
          <Field label={t('minBuffer')}>
            <input className="ltr num" inputMode="numeric" value={cash.minBuffer} onChange={(e) => setCash({ ...cash, minBuffer: Number(e.target.value.replace(/\D/g, '')) })} />
          </Field>
          <b className="small">{t('recurring')}</b>
          {cash.recurring.map((r, i) => (
            <div key={i} className="row" style={{ alignItems: 'flex-end' }}>
              <div className="grow"><Field label={t('recName')}><input value={r.name} onChange={(e) => setRec(i, 'name', e.target.value)} /></Field></div>
              <div style={{ width: 130 }}><Field label={t('recAmount')}><input className="ltr num" inputMode="numeric" value={r.amount} onChange={(e) => setRec(i, 'amount', e.target.value)} /></Field></div>
              <div style={{ width: 90 }}><Field label={t('recDay')}><input className="ltr num" inputMode="numeric" value={r.day_of_month} onChange={(e) => setRec(i, 'day_of_month', String(Math.min(28, Math.max(1, Number(e.target.value.replace(/\D/g, '')) || 1))))} /></Field></div>
              <button type="button" className="btn light sm" aria-label="Remove" onClick={() => setCash({ ...cash, recurring: cash.recurring.filter((_, j) => j !== i) })}>×</button>
            </div>
          ))}
          <div><button type="button" className="btn link small" onClick={() => setCash({ ...cash, recurring: [...cash.recurring, { name: t('defaultRent'), amount: 25_000, day_of_month: 1 }] })}>+ {t('recAdd')}</button></div>
          <button className="btn" onClick={() => { saveCashSettings(sme.id, { ...cash, recurring: cash.recurring.filter((r) => r.name && r.amount > 0) }); toast(t('saved')); }}>{t('save')}</button>
        </div>
      </div>
    </>
  );
}
