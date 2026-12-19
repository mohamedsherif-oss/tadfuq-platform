// Builds a submitted application through the API, for the credit tests.
import type { EtaDocumentSummary, MockEtaClient } from '../src/adapters/eta.js';
import type { Deps } from '../src/app.js';
import { sendPayoutVerifications } from '../src/jobs/handlers.js';
import { addDays } from '../src/lib/dates.js';
import { makeEgyptianIban } from '../src/lib/iban.js';
import { DEV_ONLY_KEY, FieldCipher } from '../src/lib/secrets.js';
import { setup, TODAY } from './helpers.js';

export const PDF = Buffer.from('%PDF-1.4\n% demo extract\n').toString('base64');
export const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64');
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString('base64');

/** Six months of statement lines: EGP 900k in and 700k out each month. */
export function statementCsv(returned = 0): string {
  const lines = ['Date,Description,Debit,Credit,Balance'];
  for (let k = 0; k < 6; k++) {
    // The 5th of each of the 6 months before this one.
    const t = new Date(`${TODAY}T00:00:00Z`);
    const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - k - 1, 5)).toISOString().slice(0, 10);
    lines.push(`${d},Collections Delta Hypermarkets,,"900,000.00","1,150,000.00"`);
    lines.push(`${addDays(d, 10)},Salaries and suppliers,"700,000.00",,"450,000.00"`);
  }
  for (let i = 0; i < returned; i++) lines.push(`${addDays(TODAY, -3 - i)},RETURNED CHQ 00${i},"50,000.00",,"400,000.00"`);
  return `${lines.join('\n')}\n`;
}

export const customer = (subject: string, phone: string, name = 'Amira Hassan') => ({
  'content-type': 'application/json', 'x-actor': subject, 'x-realm': 'customers', 'x-phone': phone, 'x-name': name,
});

/** `months` monthly invoices of `each` EGP to Delta Hypermarkets (60-day terms), issued by `taxNo`. */
export function etaDocs(taxNo: string, months: number, each: number, name = 'Sinai Foods SAE'): EtaDocumentSummary[] {
  return Array.from({ length: months }, (_, m) => ({
    uuid: `app-${taxNo}-${m}`, internalId: `S-${m}`, typeName: 'I' as const, status: 'Valid' as const, issuerId: taxNo, issuerName: name,
    receiverId: '300000001', receiverName: 'Delta Hypermarkets (demo)', dateTimeIssued: `${addDays(TODAY, -30 * m - 5)}T09:00:00Z`,
    total: each, paymentTermsDays: 60,
  }));
}

/** A company that went through every onboarding step and submitted. */
export async function submittedApplicant(taxNo = '512345678', opts: { returnedCheques?: number } = {}) {
  const ctx = await setup();
  const owner = customer(`kc-owner-${taxNo}`, `+20100${taxNo.slice(-7)}`);
  (ctx.deps.eta as MockEtaClient).setTaxpayer(`eta-${taxNo}`, etaDocs(taxNo, 12, 1_000_000));
  const res = await ctx.app.inject({ method: 'POST', url: '/applications', headers: owner,
    payload: { taxRegistrationNo: taxNo, etaClientId: `eta-${taxNo}`, etaClientSecret: 's', consent: true } });
  if (res.statusCode !== 201) throw new Error(`apply failed: ${res.body}`);
  const smeId = res.json().smeId as string;
  // Past invoices were paid on time (in real life we learn this from bank matching).
  for (const inv of await ctx.deps.store.invoices.bySme(smeId)) {
    if (inv.dueDate < TODAY) await ctx.deps.store.invoices.put({ ...inv, paidAt: inv.dueDate });
  }
  const url = (p: string) => `/smes/${smeId}${p}`;
  const call = async (method: 'POST' | 'PUT', path: string, payload?: unknown) => {
    const r = await ctx.app.inject({ method, url: url(path), headers: owner, payload: payload as object });
    if (r.statusCode >= 300) throw new Error(`${method} ${path}: ${r.body}`);
    return r.json();
  };
  await call('PUT', '/application/payout-account', { bank: 'CIB', accountHolder: 'Sinai Foods SAE', iban: makeEgyptianIban('0010000100000000555566667') });
  await sendPayoutVerifications(ctx.deps);
  await call('POST', '/payout-verification/confirm', { amount: await sentAmount(ctx.deps, smeId) });
  await call('POST', '/documents', { docType: 'commercial_register', fileName: 'cr.pdf', contentType: 'application/pdf', dataBase64: PDF, issuedOn: addDays(TODAY, -10) });
  await call('POST', '/documents', { docType: 'tax_card', fileName: 'tax.png', contentType: 'image/png', dataBase64: PNG });
  await call('POST', '/documents', { docType: 'signatory_national_id', fileName: 'id.jpg', contentType: 'image/jpeg', dataBase64: JPG });
  await call('POST', '/documents', { docType: 'bank_statement', fileName: 'cib.csv', contentType: 'text/csv',
    dataBase64: Buffer.from(statementCsv(opts.returnedCheques)).toString('base64') });
  await call('PUT', '/owners', { owners: [
    { fullName: 'Amira Hassan', nationality: 'EG', idType: 'national_id', idNumber: '29001011234567', dateOfBirth: '1990-01-01', sharePercent: 100, roles: ['shareholder', 'director', 'signatory'], pep: false },
  ] });
  await call('POST', '/identity', { nationalId: '29001011234567', fullName: 'أميرة حسن', frontJpegBase64: JPG, backJpegBase64: JPG, selfieJpegBase64: JPG });
  await call('POST', '/submit');
  return { ...ctx, smeId, owner, url };
}

export async function sentAmount(deps: Deps, smeId: string) {
  const v = (await deps.store.payoutVerifications.bySme(smeId))[0];
  return `0.${new FieldCipher(DEV_ONLY_KEY).decrypt(v.amountEnc).padStart(2, '0')}`;
}
