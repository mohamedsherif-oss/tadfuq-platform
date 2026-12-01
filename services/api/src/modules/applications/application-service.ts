import { createHash, randomInt } from 'node:crypto';
import type { EtaClient } from '../../adapters/eta.js';
import type { CompanyDocument, CompanyTerms, DocumentKind, Owner, PayoutAccount } from '../../domain/platform.js';
import type { Sme, User } from '../../domain/types.js';
import { addDays, daysBetween, monthsBetween } from '../../lib/dates.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { isValidEgyptianIban } from '../../lib/iban.js';
import { toEgp, toPiastres } from '../../lib/money.js';
import { smsText } from '../../lib/sms-text.js';
import type { SmsProvider } from '../../adapters/sms.js';
import type { Store } from '../../repositories/store.js';
import type { InvoiceService } from '../invoices/invoice-service.js';

/**
 * A business applies in six steps (progress is saved at every step):
 *  1 link the ETA e-invoicing portal → proposed limit, 2 payout account,
 *  3 documents, 4 owners and controllers, 5 identity (e-KYC), 6 submit.
 * A credit officer then approves (limit, model, rate, fee) or declines.
 */

export interface PlatformPolicy {
  minTurnover12mPiastres: number;      // EGP 5m a year
  minMonthsHistory: number;            // 6 months on ETA
  limitShareOfTurnoverBps: number;     // proposed limit = turnover × 25%
  limitRoundingPiastres: number;       // rounded down to EGP 50,000
  maxLimitPiastres: number;
  minOwnerSharePct: number;            // declared shares needed to submit
  defaultAdvanceRateBps: number;
  defaultMonthlyFeeBps: number;
  termsDays: number[];
  lateInterestMonthlyBps: number;
  buyerDefaultLimitPiastres: number;
  minInvoicePiastres: number;
  maxDaysToDue: number;
  testTransferDays: number;
  testTransferAttempts: number;
  kycAttemptsPer24h: number;
  collectionIban: string;              // Tadfuq's collection account at the partner bank
  collectionBank: string;
}

const EGP = 100;
export const defaultPlatformPolicy = (collectionIban: string): PlatformPolicy => ({
  minTurnover12mPiastres: 5_000_000 * EGP,
  minMonthsHistory: 6,
  limitShareOfTurnoverBps: 2_500,
  limitRoundingPiastres: 50_000 * EGP,
  maxLimitPiastres: 10_000_000 * EGP,
  minOwnerSharePct: 25,
  defaultAdvanceRateBps: 9_000,
  defaultMonthlyFeeBps: 250,           // 2.5% per 30 days
  termsDays: [30, 45, 60, 90],
  lateInterestMonthlyBps: 300,         // demo: 3% a month; 0 at launch until counsel confirms
  buyerDefaultLimitPiastres: 10_000_000 * EGP,
  minInvoicePiastres: 10_000 * EGP,
  maxDaysToDue: 120,
  testTransferDays: 7,
  testTransferAttempts: 5,
  kycAttemptsPer24h: 3,
  collectionIban,
  collectionBank: 'Partner bank (to be signed)',
});

const REQUIRED_DOCS: DocumentKind[] = ['commercial_register', 'tax_card', 'signatory_id'];
const MAX_DOC_BYTES = 5 * 1024 * 1024;

export class ApplicationService {
  constructor(
    private readonly store: Store,
    private readonly eta: EtaClient,
    private readonly invoices: InvoiceService,
    private readonly sms: SmsProvider,
    private readonly policy: PlatformPolicy,
    private readonly today: () => string,
    /** Demo mode: gives a newly linked company fictional ETA history. */
    private readonly provision?: (taxNo: string, legalName: string) => void,
    /** Demo mode: the test transfer goes out at once instead of with the next payout batch. */
    private readonly sendTestTransferNow = false,
  ) {}

  // --- Step 1: link the ETA portal ------------------------------------------------------------
  async linkEta(user: User, input: { taxRegistrationNo: string; legalName: string; sector?: string }, actor: string): Promise<Sme> {
    if (!/^\d{9}$/.test(input.taxRegistrationNo)) throw unprocessable('The tax registration number has 9 digits');
    if (user.smeId) throw conflict('You already have a company on Tadfuq');
    const existing = this.store.smes.all().find((s) => s.taxRegistrationNo === input.taxRegistrationNo);
    if (existing) throw new AppError(409, 'already_customer', 'This business already has an account. Ask its owner to add you, or call Tadfuq');

    this.provision?.(input.taxRegistrationNo, input.legalName.trim());
    const today = this.today();
    const docs = await this.eta.listDocuments({ clientId: `tadfuq-${input.taxRegistrationNo}`, clientSecret: 'authorised' }, { from: addDays(today, -400), to: today });
    const issued = docs.filter((d) => d.issuerId === input.taxRegistrationNo && d.status === 'Valid');
    if (!issued.length) throw new AppError(422, 'not_registered', 'This tax number is not registered on the ETA e-invoicing portal');
    const yearAgo = addDays(today, -365);
    const lastYear = issued.filter((d) => d.dateTimeIssued.slice(0, 10) >= yearAgo);
    const turnover = lastYear.reduce((a, d) => a + (d.typeName === 'C' ? -1 : 1) * toPiastres(d.total), 0);
    const first = issued.map((d) => d.dateTimeIssued.slice(0, 10)).sort()[0];
    const months = monthsBetween(first, today);
    if (months < this.policy.minMonthsHistory) throw new AppError(422, 'short_history', `Tadfuq needs at least ${this.policy.minMonthsHistory} months of e-invoices; you have ${months}`);
    if (turnover < this.policy.minTurnover12mPiastres) throw new AppError(422, 'below_minimum', `Tadfuq needs at least EGP ${toEgp(this.policy.minTurnover12mPiastres).toLocaleString('en')} of e-invoices a year; you issued EGP ${toEgp(turnover).toLocaleString('en')}`);

    const p = this.policy;
    const proposed = Math.min(p.maxLimitPiastres, Math.floor((turnover * p.limitShareOfTurnoverBps) / 10_000 / p.limitRoundingPiastres) * p.limitRoundingPiastres);
    const sme: Sme = {
      id: this.store.newId(), legalName: input.legalName.trim(), taxRegistrationNo: input.taxRegistrationNo, sector: input.sector,
      kycStatus: 'pending', status: 'draft', etaOnboardedOn: `${first.slice(0, 7)}-01`,
      etaCredentials: { clientId: `tadfuq-${input.taxRegistrationNo}`, clientSecret: 'authorised' },
      etaLink: { linkedAt: new Date().toISOString(), turnover12mPiastres: turnover, monthsHistory: months, invoicesIssued: lastYear.length, proposedLimitPiastres: proposed },
      owners: [], createdAt: new Date().toISOString(),
    };
    this.store.smes.put(sme);
    user.smeId = sme.id;
    this.store.users.put(user);
    this.store.audit.append({ actor, action: 'application.eta_linked', entity: 'sme', entityId: sme.id, details: { taxNo: sme.taxRegistrationNo, turnover: toEgp(turnover), months, proposedLimit: toEgp(proposed) } });
    await this.invoices.syncFromEta(sme, { from: addDays(today, -400), to: today }, actor);
    return this.get(sme.id);
  }

  // --- Step 2: payout account ------------------------------------------------------------------
  async setPayoutAccount(sme: Sme, input: { bank: string; holder: string; iban: string }, actor: string, viaStaff = false): Promise<Sme> {
    if (!viaStaff && sme.status !== 'draft') throw new AppError(409, 'locked', 'After submitting, the payout account is changed through Tadfuq with verification');
    const iban = input.iban.replace(/\s+/g, '').toUpperCase();
    if (!isValidEgyptianIban(iban)) throw unprocessable('Enter a valid Egyptian IBAN: EG followed by 27 digits');
    if (!input.holder.trim() || !input.bank.trim()) throw unprocessable('Enter the bank and the account holder');
    const acc: PayoutAccount = {
      bank: input.bank.trim(), holder: input.holder.trim(), iban, status: 'pending',
      testRef: `TQV-${randomInt(100_000, 999_999)}`, testAmountPiastres: randomInt(1, 100), attempts: 0, createdAt: new Date().toISOString(),
    };
    sme.payoutAccount = acc;
    sme.payoutIban = iban;
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'payout_account.set', entity: 'sme', entityId: sme.id, details: { last4: iban.slice(-4), bank: acc.bank, testRef: acc.testRef } });
    for (const u of this.usersOf(sme.id)) await this.sms.send(u.mobile, smsText(viaStaff ? 'payoutAccountChanged' : 'testTransfer', u.lang, { company: sme.legalName, last4: iban.slice(-4), ref: acc.testRef }));
    if (this.sendTestTransferNow) this.markTestTransferSent(sme.id, 'demo:payout-batch');
    return this.get(sme.id);
  }

  /** Called when the payout batch carrying the test transfer is confirmed. */
  markTestTransferSent(smeId: string, actor: string) {
    const sme = this.get(smeId);
    const acc = sme.payoutAccount;
    if (!acc || acc.status !== 'pending') return;
    acc.status = 'sent';
    acc.sentAt = new Date().toISOString();
    acc.deadline = addDays(this.today(), this.policy.testTransferDays);
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'payout_account.test_sent', entity: 'sme', entityId: sme.id, details: { testRef: acc.testRef } });
  }

  confirmTestAmount(sme: Sme, amountText: string, actor: string): Sme {
    const acc = sme.payoutAccount;
    if (!acc) throw notFound('Payout account');
    if (acc.status === 'verified') return sme;
    if (acc.status !== 'sent') throw new AppError(409, 'not_sent', 'The test transfer has not been sent yet');
    if (acc.deadline && this.today() > acc.deadline) { acc.status = 'failed'; this.store.smes.put(sme); throw new AppError(410, 'expired', 'The 7 days to enter the amount have passed: contact Tadfuq for a new test transfer'); }
    const m = amountText.trim().replace(',', '.').match(/^0?\.(\d{1,2})$|^0$/);
    const piastres = m ? Math.round(Number(`0.${(m[1] ?? '0').padEnd(2, '0')}`) * 100) : NaN;
    acc.attempts++;
    if (piastres !== acc.testAmountPiastres) {
      if (acc.attempts >= this.policy.testTransferAttempts) acc.status = 'failed';
      this.store.smes.put(sme);
      this.store.audit.append({ actor, action: 'payout_account.test_wrong', entity: 'sme', entityId: sme.id, details: { attempts: acc.attempts } });
      throw new AppError(422, acc.status === 'failed' ? 'verification_failed' : 'wrong_amount',
        acc.status === 'failed' ? 'Too many wrong amounts: contact Tadfuq for a new test transfer' : `That is not the amount: ${this.policy.testTransferAttempts - acc.attempts} tries left`);
    }
    acc.status = 'verified';
    acc.verifiedAt = new Date().toISOString();
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'payout_account.verified', entity: 'sme', entityId: sme.id, details: { last4: acc.iban.slice(-4) } });
    return sme;
  }

  // --- Step 3: documents ----------------------------------------------------------------------
  uploadDocument(sme: Sme, input: { kind: DocumentKind; fileName: string; data: string }, actor: string): CompanyDocument {
    if (sme.status !== 'draft' && sme.status !== 'active') throw new AppError(409, 'locked', 'Documents can\'t be changed while the application is in review');
    const m = input.data.match(/^data:(application\/pdf|image\/jpeg|image\/png);base64,(.+)$/);
    if (!m) throw unprocessable('Upload a PDF, JPG or PNG file');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > MAX_DOC_BYTES) throw unprocessable('Files can be up to 5 MB');
    if (buf.length < 200) throw unprocessable('The file looks empty');
    const doc: CompanyDocument = {
      id: this.store.newId(), smeId: sme.id, kind: input.kind, fileName: input.fileName.slice(0, 120), mime: m[1], bytes: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'), uploadedAt: new Date().toISOString(), uploadedBy: actor,
    };
    // One file per required kind: a new upload replaces the old one.
    if (input.kind !== 'other') for (const d of this.store.documents.bySme(sme.id).filter((x) => x.kind === input.kind)) this.removeDocument(sme, d.id, actor, true);
    this.store.documents.put(doc);
    this.store.files.set(doc.id, buf);
    this.store.audit.append({ actor, action: 'document.uploaded', entity: 'document', entityId: doc.id, details: { smeId: sme.id, kind: doc.kind, bytes: doc.bytes, sha256: doc.sha256 } });
    return doc;
  }

  removeDocument(sme: Sme, docId: string, actor: string, replacing = false) {
    if (!replacing && sme.status !== 'draft') throw new AppError(409, 'locked', 'Documents can\'t be removed after submitting');
    const d = this.store.documents.get(docId);
    if (!d || d.smeId !== sme.id) throw notFound('Document');
    // Documents are never physically deleted from the record; the row is marked replaced.
    this.store.documents.put({ ...d, kind: d.kind, fileName: `${d.fileName} (removed)`, smeId: `removed:${sme.id}` });
    this.store.audit.append({ actor, action: replacing ? 'document.replaced' : 'document.removed', entity: 'document', entityId: d.id, details: { smeId: sme.id } });
  }

  // --- Step 4: owners and controllers -----------------------------------------------------------
  saveOwner(sme: Sme, input: Omit<Owner, 'id' | 'review'> & { id?: string }, actor: string): Sme {
    if (sme.status !== 'draft') throw new AppError(409, 'locked', 'After submitting, the list is locked: contact Tadfuq to change it');
    if (input.sharePct < 0 || input.sharePct > 100) throw unprocessable('Share must be between 0 and 100%');
    if (!input.roles.length) throw unprocessable('Choose at least one role');
    if (!/^[A-Z0-9]{6,20}$/i.test(input.idNumber.replace(/\s+/g, ''))) throw unprocessable('Enter the national ID or passport number');
    const owners = sme.owners ?? [];
    const others = owners.filter((o) => o.id !== input.id);
    if (others.reduce((a, o) => a + o.sharePct, 0) + input.sharePct > 100) throw unprocessable('Declared shares can\'t be more than 100%');
    const owner: Owner = { ...input, id: input.id ?? this.store.newId(), idNumber: input.idNumber.replace(/\s+/g, '') };
    sme.owners = [...others, owner];
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: input.id ? 'owner.updated' : 'owner.added', entity: 'sme', entityId: sme.id, details: { ownerId: owner.id, roles: owner.roles, sharePct: owner.sharePct, pep: owner.pep } });
    return sme;
  }

  removeOwner(sme: Sme, ownerId: string, actor: string): Sme {
    if (sme.status !== 'draft') throw new AppError(409, 'locked', 'After submitting, the list is locked: contact Tadfuq to change it');
    sme.owners = (sme.owners ?? []).filter((o) => o.id !== ownerId);
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'owner.removed', entity: 'sme', entityId: sme.id, details: { ownerId } });
    return sme;
  }

  // --- Step 6: submit and decision --------------------------------------------------------------
  checklist(sme: Sme, user?: User) {
    const docs = this.store.documents.bySme(sme.id);
    const shares = (sme.owners ?? []).reduce((a, o) => a + o.sharePct, 0);
    return {
      etaLinked: Boolean(sme.etaLink),
      payoutAccount: Boolean(sme.payoutAccount),
      payoutVerified: sme.payoutAccount?.status === 'verified',
      documents: REQUIRED_DOCS.every((k) => docs.some((d) => d.kind === k)),
      missingDocuments: REQUIRED_DOCS.filter((k) => !docs.some((d) => d.kind === k)),
      owners: shares >= this.policy.minOwnerSharePct,
      sharesDeclared: shares,
      minShares: this.policy.minOwnerSharePct,
      signatory: (sme.owners ?? []).some((o) => o.roles.includes('signatory')),
      identity: sme.kycStatus === 'verified',
      emailConfirmed: Boolean(user?.emailConfirmed),
    };
  }

  async submit(sme: Sme, user: User, actor: string): Promise<Sme> {
    if (sme.status !== 'draft') throw conflict(`The application is ${(sme.status ?? 'draft').replace('_', ' ')}`);
    const c = this.checklist(sme, user);
    const missing = [
      !c.etaLinked && 'link the e-invoicing portal', !c.payoutAccount && 'add the payout account', !c.documents && 'upload the required documents',
      !c.owners && `declare owners holding at least ${c.minShares}%`, !c.signatory && 'add the authorised signatory', !c.identity && 'verify your identity',
      !c.emailConfirmed && 'confirm your email',
    ].filter(Boolean);
    if (missing.length) throw new AppError(422, 'incomplete', `Before submitting: ${missing.join(', ')}`);
    sme.status = 'in_review';
    sme.submittedAt = new Date().toISOString();
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'application.submitted', entity: 'sme', entityId: sme.id, details: {} });
    for (const u of this.usersOf(sme.id)) await this.sms.send(u.mobile, smsText('applicationReceived', u.lang, { company: sme.legalName }));
    return sme;
  }

  /** Credit decision. Back office in production; demo mode exposes it as a demo control. */
  async decide(smeId: string, input: { outcome: 'approved' | 'declined'; note?: string; terms?: Partial<Omit<CompanyTerms, 'approvedAt' | 'approvedBy'>> }, actor: string): Promise<Sme> {
    const sme = this.get(smeId);
    if (sme.status !== 'in_review') throw conflict('Only applications in review can be decided');
    if (input.outcome === 'declined' && !input.note) throw unprocessable('Write the reason the customer will see');
    const p = this.policy;
    sme.decision = { at: new Date().toISOString(), by: actor, outcome: input.outcome, note: input.note };
    if (input.outcome === 'approved') {
      if (!sme.payoutAccount) throw unprocessable('A payout account must be on file');
      const t = input.terms ?? {};
      const limit = t.creditLimitPiastres ?? sme.etaLink?.proposedLimitPiastres ?? 0;
      if (limit > (sme.etaLink?.proposedLimitPiastres ?? 0) && !input.note) throw unprocessable('A limit above the proposed limit needs a reason');
      const rate = t.advanceRateBps ?? p.defaultAdvanceRateBps;
      const fee = t.monthlyFeeBps ?? p.defaultMonthlyFeeBps;
      if (rate < 5_000 || rate > 9_500) throw unprocessable('Advance rate must be between 50% and 95%');
      if (fee < 50 || fee > 1_000) throw unprocessable('Monthly fee must be between 0.5% and 10%');
      sme.terms = {
        model: t.model ?? 'advance', creditLimitPiastres: limit, advanceRateBps: rate, monthlyFeeBps: fee,
        termsDays: t.termsDays ?? p.termsDays, lateInterestMonthlyBps: t.lateInterestMonthlyBps ?? p.lateInterestMonthlyBps,
        approvedAt: sme.decision.at, approvedBy: actor, note: input.note,
      };
      sme.status = 'active';
    } else {
      sme.status = 'declined';
    }
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: `application.${input.outcome}`, entity: 'sme', entityId: sme.id, details: { note: input.note, terms: sme.terms && { ...sme.terms, creditLimit: toEgp(sme.terms.creditLimitPiastres) } } });
    for (const u of this.usersOf(sme.id)) {
      await this.sms.send(u.mobile, smsText(input.outcome, u.lang, { company: sme.legalName, limit: toEgp(sme.terms?.creditLimitPiastres ?? 0).toLocaleString('en') }));
    }
    return sme;
  }

  usersOf(smeId: string) { return this.store.users.all().filter((u) => u.smeId === smeId); }

  get(smeId: string): Sme {
    const s = this.store.smes.get(smeId);
    if (!s) throw notFound('SME');
    return s;
  }

  documents(smeId: string) { return this.store.documents.bySme(smeId).sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt)); }

  static ownerView(o: Owner) { return { ...o, idNumber: `****${o.idNumber.slice(-4)}` }; }

  static payoutView(a?: PayoutAccount) {
    if (!a) return undefined;
    const { testAmountPiastres, iban, ...rest } = a;
    return { ...rest, ibanLast4: iban.slice(-4), ibanMasked: `${iban.slice(0, 4)} **** **** **** **** **** ${iban.slice(-4)}` };
  }

  daysToDeadline(a?: PayoutAccount) { return a?.deadline ? daysBetween(this.today(), a.deadline) : undefined; }
}
