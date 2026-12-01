import { createHash } from 'node:crypto';
import type { Advance } from '../../domain/platform.js';
import type { Invoice, Sme } from '../../domain/types.js';
import { toEgp } from '../../lib/money.js';

// Receivables financing agreement and its Schedule 1, in English and Arabic.
// Both are signed; the Arabic text prevails. The fingerprint covers both texts,
// so the signing code signs exactly what was on screen. The wording is a
// template for counsel to finalise.

export const AGREEMENT_VERSION = 'RFA-2026-12';

const egp = (p: number) => toEgp(p).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;

export interface AgreementInput {
  advance: Advance;
  sme: Sme;
  invoices: (Invoice & { counterpartyName?: string; net: number })[];
  signerName: string;
  collectionIban: string;
}

export function agreementTexts(x: AgreementInput): { en: string; ar: string; sha256: string } {
  const a = x.advance;
  const rows = x.invoices.map((i) => `${i.internalId ?? i.etaUuid} | ${i.counterpartyName ?? ''} | due ${i.dueDate} | EGP ${egp(i.net)}`).join('\n');
  const rowsAr = x.invoices.map((i) => `${i.internalId ?? i.etaUuid} | ${i.counterpartyName ?? ''} | تستحق ${i.dueDate} | ${egp(i.net)} ج.م`).join('\n');
  const iban4 = x.sme.payoutAccount?.iban.slice(-4) ?? '';

  const termsEn = a.model === 'advance'
    ? `3. Fee and repayment. The Client shall pay a fee of ${pct(a.monthlyFeeBps)} of the advance for each 30 days, charged by the day from the payout date (minimum one day) up to ${a.termDays} days. The Client shall repay the advance and the fee, EGP ${egp(a.advancePiastres + a.feePiastres)} in total, by ${a.repayDate}, by transfer to Tadfuq's collection account ${x.collectionIban} quoting ${a.ref}. Repaying early reduces the fee.`
    : `3. Discount and fee. Tadfuq deducts a discount of EGP ${egp(a.discountPiastres)} (annual rate ${pct(a.annualRateBps ?? 0)}) and a service fee of EGP ${egp(a.feePiastres)} from the advance. The buyers pay the invoices at their due dates; Tadfuq keeps the advance and pays the Client the remainder. If a buyer has not paid by ${a.repayDate}, the Client shall repay the advance on demand (with recourse).`;
  const termsAr = a.model === 'advance'
    ? `3. الرسوم والسداد. يلتزم العميل بسداد رسوم قدرها ${pct(a.monthlyFeeBps)} من مبلغ التمويل عن كل 30 يومًا، تُحتسب يوميًا من تاريخ الصرف (يوم واحد كحد أدنى) وحتى ${a.termDays} يومًا. ويلتزم العميل بسداد التمويل والرسوم بإجمالي ${egp(a.advancePiastres + a.feePiastres)} ج.م في موعد أقصاه ${a.repayDate} بالتحويل إلى حساب التحصيل الخاص بتدفق ${x.collectionIban} مع ذكر المرجع ${a.ref}. السداد المبكر يخفض الرسوم.`
    : `3. الخصم والرسوم. يخصم تدفق مبلغ ${egp(a.discountPiastres)} ج.م كخصم (بمعدل سنوي ${pct(a.annualRateBps ?? 0)}) ورسوم خدمة ${egp(a.feePiastres)} ج.م من مبلغ التمويل. يسدد المشترون الفواتير في تواريخ استحقاقها، ويحتفظ تدفق بمبلغ التمويل ويحوّل الباقي للعميل. وإذا لم يسدد المشتري حتى ${a.repayDate} يلتزم العميل برد مبلغ التمويل عند الطلب (مع حق الرجوع).`;

  const en = [
    `RECEIVABLES FINANCING AGREEMENT  ${a.ref}  (template ${AGREEMENT_VERSION})`,
    `Between Tadfuq (the "Factor") and ${x.sme.legalName}, tax registration number ${x.sme.taxRegistrationNo} (the "Client"), represented by ${x.signerName}.`,
    `1. Assignment. The Client assigns to Tadfuq the receivables listed in Schedule 1, with all rights to collect them (Law 176 of 2018 on financial leasing and factoring).`,
    `2. Advance. Tadfuq advances ${pct(a.advanceRateBps)} of the invoice value, EGP ${egp(a.advancePiastres)}, to the Client's verified account ending ${iban4}.`,
    termsEn,
    `4. Late payment. An amount not paid when due bears late-payment interest of ${pct(a.lateInterestRateMonthlyBps)} a month, charged by the day. Payments are applied to amounts due for cancelled or credited invoices first, then late interest, then fees, then the advance.`,
    `5. Cancelled or credited invoices. If an invoice is cancelled on the ETA portal or reduced by a credit note, the Client repays the matching share of the advance within 5 business days.`,
    `6. Default. If an amount remains unpaid 90 days after its due date, Tadfuq may declare a default: new financing is paused, all other advances become due at once, and Tadfuq may notify the buyers and collect the invoices directly.`,
    `7. Registry. The invoices are checked and frozen in Tadfuq's favour on the FRA factoring invoice registry (FRA Decision 51 of 2026) until the advance is repaid.`,
    `8. Warranties. The Client confirms the invoices are genuine, unpaid, and not financed, assigned or pledged elsewhere.`,
    `9. Language and law. This agreement is made in Arabic and English; the Arabic text prevails. Egyptian law applies; the Cairo Economic Court has jurisdiction.`,
    `SCHEDULE 1: RECEIVABLES\n${rows}\nInvoice total EGP ${egp(a.invoiceTotalPiastres)} · Advance EGP ${egp(a.advancePiastres)} · Repayment date ${a.repayDate}`,
  ].join('\n\n');

  const ar = [
    `عقد تمويل حقوق مالية (تخصيم)  ${a.ref}  (نموذج ${AGREEMENT_VERSION})`,
    `بين تدفق ("المخصِّم") و${x.sme.legalName}، رقم التسجيل الضريبي ${x.sme.taxRegistrationNo} ("العميل")، ويمثلها ${x.signerName}.`,
    `1. الحوالة. يحيل العميل إلى تدفق الحقوق المالية الواردة في الملحق رقم 1 بكافة حقوق تحصيلها (القانون رقم 176 لسنة 2018 بشأن التأجير التمويلي والتخصيم).`,
    `2. التمويل. يقدم تدفق ${pct(a.advanceRateBps)} من قيمة الفواتير بمبلغ ${egp(a.advancePiastres)} ج.م إلى حساب العميل الموثّق المنتهي بـ${iban4}.`,
    termsAr,
    `4. التأخر في السداد. يستحق على أي مبلغ لم يُسدد في موعده عائد تأخير قدره ${pct(a.lateInterestRateMonthlyBps)} شهريًا يُحتسب يوميًا. وتُخصم المدفوعات أولًا من المبالغ المستحقة عن الفواتير الملغاة أو المخفضة، ثم عائد التأخير، ثم الرسوم، ثم أصل التمويل.`,
    `5. الفواتير الملغاة أو المخفضة. إذا أُلغيت فاتورة على منظومة الفاتورة الإلكترونية أو خُفضت بإشعار دائن، يرد العميل الحصة المقابلة من التمويل خلال 5 أيام عمل.`,
    `6. التعثر. إذا ظل مبلغ غير مسدد لمدة 90 يومًا بعد استحقاقه جاز لتدفق إعلان التعثر: يتوقف التمويل الجديد، وتصبح باقي التمويلات مستحقة فورًا، ويجوز لتدفق إخطار المشترين وتحصيل الفواتير مباشرة.`,
    `7. السجل. يتم الاستعلام عن الفواتير وتجميدها لصالح تدفق في سجل فواتير التخصيم لدى الهيئة العامة للرقابة المالية (قرار الهيئة رقم 51 لسنة 2026) حتى سداد التمويل.`,
    `8. الإقرارات. يقر العميل بأن الفواتير حقيقية وغير مسددة وغير ممولة أو محالة أو مرهونة لدى الغير.`,
    `9. اللغة والقانون. حُرر هذا العقد باللغتين العربية والإنجليزية ويُعتد بالنص العربي. ويخضع للقانون المصري وتختص به المحكمة الاقتصادية بالقاهرة.`,
    `الملحق رقم 1: الحقوق المالية\n${rowsAr}\nإجمالي الفواتير ${egp(a.invoiceTotalPiastres)} ج.م · التمويل ${egp(a.advancePiastres)} ج.م · تاريخ السداد ${a.repayDate}`,
  ].join('\n\n');

  const sha256 = createHash('sha256').update(JSON.stringify({ en, ar })).digest('hex');
  return { en, ar, sha256 };
}
