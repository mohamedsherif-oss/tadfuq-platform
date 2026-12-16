import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { DirectoryError, UserDirectory } from '../../adapters/directory.js';
import type { EtaClient, EtaCredentials, EtaDocumentSummary, SimulatedEtaClient } from '../../adapters/eta.js';
import type { IdentityProvider } from '../../adapters/identity.js';
import type { PaymentProvider } from '../../adapters/payments.js';
import type { SmsSender } from '../../adapters/sms.js';
import type { DocumentStorage } from '../../adapters/storage.js';
import type { Principal } from '../../auth/authenticate.js';
import type { OnboardingPolicy } from '../../config/index.js';
import type {
  CompanyRole, CompanyUser, DocumentType, OwnerRole, PayoutVerification, Sme, SmeDocument, SmeOwner,
} from '../../domain/types.js';
import { rateLimit, type KeyValue } from '../../infra/kv.js';
import { addDays, daysBetween, monthsBetween } from '../../lib/dates.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { isValidEgyptianIban, normalizeIban } from '../../lib/iban.js';
import { toEgp, toPiastres } from '../../lib/money.js';
import { parseNationalId } from '../../lib/national-id.js';
import type { FieldCipher } from '../../lib/secrets.js';
import type { Store } from '../../repositories/store.js';
import type { InvoiceService } from '../invoices/invoice-service.js';

export const REQUIRED_DOCUMENTS: DocumentType[] = ['commercial_register', 'tax_card', 'signatory_national_id', 'bank_statement'];
/** Types where every upload is kept (several accounts or months), not replaced. */
const MULTIPLE: DocumentType[] = ['bank_statement', 'other'];
const EGYPT_MOBILE = /^\+201[0125]\d{8}$/;
const OTP_TTL_SEC = 600;
const OTP_ATTEMPTS = 5;

export interface OnboardingDeps {
  store: Store;
  kv: KeyValue;
  eta: EtaClient;
  invoices: InvoiceService;
  directory: UserDirectory;
  identity: IdentityProvider;
  payments: PaymentProvider;
  sms: SmsSender;
  storage: DocumentStorage;
  cipher: FieldCipher;
  policy: OnboardingPolicy;
  today: () => string;
  /** Pilot: show the test-transfer amount that the simulated bank "sent". */
  showSimulated?: boolean;
}

export interface OwnerInput {
  fullName: string; nationality: string; idType: 'national_id' | 'passport'; idNumber: string;
  dateOfBirth: string; sharePercent: number; roles: OwnerRole[]; pep: boolean;
}

/**
 * Onboarding (system manual, section 2): sign-up by SMS code, ETA link and
 * proposed limit, payout account and its test transfer, documents, owners and
 * controllers, the signatory's identity check, submit. Plus the company's team:
 * the owner invites users and sets their role.
 */
export class OnboardingService {
  constructor(private readonly d: OnboardingDeps) {}

  // --- Sign-up ------------------------------------------------------------------------------
  async signupStart(phone: string, lang: 'en' | 'ar', ip: string) {
    if (!EGYPT_MOBILE.test(phone)) throw unprocessable('Enter an Egyptian mobile number in the form +2010XXXXXXXX');
    if (!(await rateLimit(this.d.kv, `signup-ip:${ip}`, 10, 3600)).allowed
      || !(await rateLimit(this.d.kv, `signup-phone:${phone}`, 3, 900)).allowed) {
      throw new AppError(429, 'too_many_codes', 'Too many codes requested. Try again later');
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.d.kv.set(`signup:${phone}`, JSON.stringify({ hash: otpHash(phone, code), attempts: 0 }), OTP_TTL_SEC);
    const text = lang === 'ar'
      ? `رمز التسجيل في تدفق: ${code}. صالح 10 دقائق. لا تشاركه مع أحد.`
      : `Your Tadfuq sign-up code is ${code}. Valid for 10 minutes. Never share it.`;
    const sent = await this.d.sms.send({ to: phone, text, purpose: 'otp' });
    if (!sent.accepted) throw new AppError(502, 'sms_failed', 'We could not send the code. Try again');
    return { expiresInSec: OTP_TTL_SEC };
  }

  async signupComplete(input: { phone: string; code: string; password: string; fullName: string; email?: string; lang: 'en' | 'ar' }) {
    const key = `signup:${input.phone}`;
    const raw = await this.d.kv.get(key);
    if (!raw) throw new AppError(410, 'code_expired', 'The code has expired. Ask for a new one');
    const st = JSON.parse(raw) as { hash: string; attempts: number };
    if (!safeEqual(st.hash, otpHash(input.phone, input.code))) {
      st.attempts++;
      if (st.attempts >= OTP_ATTEMPTS) await this.d.kv.del(key); else await this.d.kv.set(key, JSON.stringify(st), OTP_TTL_SEC);
      throw new AppError(401, 'wrong_code', st.attempts >= OTP_ATTEMPTS ? 'Too many wrong attempts. Ask for a new code' : 'Wrong code');
    }
    let subject: string;
    try {
      ({ subject } = await this.d.directory.createCustomer({ phone: input.phone, fullName: input.fullName, email: input.email, password: input.password, locale: input.lang }));
    } catch (e) {
      const err = e as DirectoryError;
      if (err.code === 'exists') throw conflict('An account with this mobile number already exists. Sign in instead');
      if (err.code === 'weak_password' || err.code === 'invalid') throw unprocessable(err.message);
      throw new AppError(503, 'directory_unavailable', 'Sign-up is unavailable right now. Try again shortly');
    }
    await this.d.kv.del(key);
    await this.d.store.audit.append({ actor: subject, action: 'customer.signed_up', entity: 'user', entityId: subject, details: { phoneLast4: input.phone.slice(-4) } });
    const joined = await this.claimInvitations(subject, input.phone);
    return { subject, joinedCompanies: joined };
  }

  /** Links any invitations for this verified mobile number to the user. */
  async claimInvitations(subject: string, phone?: string): Promise<string[]> {
    if (!phone) return [];
    const out: string[] = [];
    for (const inv of await this.d.store.companyUsers.invitedByPhone(phone)) {
      inv.subject = subject; inv.status = 'active'; inv.updatedAt = now();
      await this.d.store.companyUsers.put(inv);
      await this.d.store.audit.append({ actor: subject, action: 'company_user.joined', entity: 'sme', entityId: inv.smeId, details: { role: inv.role } });
      out.push(inv.smeId);
    }
    return out;
  }

  // --- Step 1: link the ETA portal ---------------------------------------------------------------
  async createApplication(p: Principal, input: { taxRegistrationNo: string; etaClientId: string; etaClientSecret: string; consent: boolean; legalName?: string }) {
    if (p.realm !== 'customers') throw new AppError(403, 'forbidden', 'Applications are made by customers');
    if (!p.phone) throw unprocessable('Your account has no verified mobile number');
    if (!input.consent) throw unprocessable('Authorise read-only access to your e-invoices to continue');
    if (!/^\d{9}$/.test(input.taxRegistrationNo)) throw unprocessable('The tax registration number has 9 digits');
    if (await this.d.store.smes.byTaxNo(input.taxRegistrationNo)) {
      throw conflict('This business already has an account. Ask its owner to invite you');
    }
    const creds: EtaCredentials = { clientId: input.etaClientId, clientSecret: input.etaClientSecret };
    const today = this.d.today();
    const sim = this.d.eta as Partial<SimulatedEtaClient>;
    if (sim.simulateTaxpayer) {
      if (!input.legalName || input.legalName.trim().length < 3) throw unprocessable('Enter the company’s legal name (the e-invoicing portal is simulated in this pilot)');
      sim.simulateTaxpayer(creds, input.taxRegistrationNo, input.legalName.trim());
    }
    let docs: EtaDocumentSummary[];
    try { docs = await this.d.eta.listDocuments(creds, { from: addDays(today, -365), to: today }); }
    catch { throw unprocessable('We could not sign in to the e-invoicing portal with these credentials. Check them and try again'); }

    const profile = this.etaProfile(input.taxRegistrationNo, docs, today);
    if (!profile.legalName) throw unprocessable('This tax number has issued no e-invoices on the portal');
    const pol = this.d.policy;
    if (profile.monthsHistory < pol.minMonthsHistory) throw unprocessable(`At least ${pol.minMonthsHistory} months of e-invoicing are needed (found ${profile.monthsHistory})`);
    if (profile.turnover12mPiastres < pol.minTurnover12mPiastres) {
      throw unprocessable(`Turnover on the portal must be at least EGP ${toEgp(pol.minTurnover12mPiastres).toLocaleString('en')} a year (found EGP ${toEgp(profile.turnover12mPiastres).toLocaleString('en')})`);
    }
    const proposed = Math.min(pol.maxLimitPiastres,
      Math.floor((profile.turnover12mPiastres * pol.limitShareBps) / 10_000 / pol.limitRoundingPiastres) * pol.limitRoundingPiastres);

    const sme: Sme = {
      id: this.d.store.newId(), legalName: profile.legalName, taxRegistrationNo: input.taxRegistrationNo, status: 'draft',
      kycStatus: 'pending', etaCredentials: creds, etaOnboardedOn: profile.firstIssuedOn,
      etaProfile: { turnover12mPiastres: profile.turnover12mPiastres, monthsHistory: profile.monthsHistory, invoiceCount12m: profile.invoiceCount, proposedLimitPiastres: proposed },
      createdAt: now(),
    };
    const owner: CompanyUser = {
      id: this.d.store.newId(), smeId: sme.id, subject: p.subject, phone: p.phone, fullName: p.name ?? p.username,
      role: 'owner', status: 'active', createdAt: now(), updatedAt: now(),
    };
    await this.d.store.transaction(async () => {
      await this.d.store.smes.put(sme);
      await this.d.store.companyUsers.put(owner);
      await this.d.store.audit.append({ actor: p.subject, action: 'application.started', entity: 'sme', entityId: sme.id,
        details: { taxRegistrationNo: sme.taxRegistrationNo, ...sme.etaProfile } });
    });
    await this.d.invoices.syncFromEta(sme, { from: addDays(today, -365), to: today }, p.subject);
    return sme;
  }

  /** What 12 months of the taxpayer's own e-invoices say. Turnover = invoices − credit notes + debit notes. */
  etaProfile(taxNo: string, docs: EtaDocumentSummary[], today: string) {
    const own = docs.filter((d) => d.issuerId === taxNo && d.status === 'Valid');
    let turnover = 0;
    for (const d of own) turnover += (d.typeName === 'C' ? -1 : 1) * toPiastres(d.total);
    const issued = own.map((d) => d.dateTimeIssued.slice(0, 10)).sort();
    const first = issued[0];
    return {
      legalName: own[0]?.issuerName,
      turnover12mPiastres: Math.max(0, turnover),
      invoiceCount: own.filter((d) => d.typeName === 'I').length,
      firstIssuedOn: first,
      monthsHistory: first ? monthsBetween(first, today) + 1 : 0,
    };
  }

  // --- Step 2: payout account ---------------------------------------------------------------------
  async setPayoutAccount(sme: Sme, p: Principal, input: { bank: string; accountHolder: string; iban: string }) {
    if (sme.status !== 'draft') throw conflict('After submitting, the payout account is changed through Tadfuq with verification');
    if (!isValidEgyptianIban(input.iban)) throw unprocessable('Not a valid Egyptian IBAN (29 characters starting with EG)');
    sme.payoutIban = normalizeIban(input.iban);
    sme.payoutBank = input.bank;
    sme.payoutAccountHolder = input.accountHolder;
    await this.d.store.transaction(async () => {
      await this.d.store.smes.put(sme);
      await this.startPayoutVerification(sme, p.subject);
    });
    // Pilot: the simulated bank has no banking hours, so the test transfer goes at once.
    if (this.d.showSimulated) await this.sendPendingVerifications();
    return this.payoutStatus(sme.id);
  }

  /** A new test transfer for the company's current payout account. Cancels any open one. */
  async startPayoutVerification(sme: Sme, actor: string): Promise<PayoutVerification> {
    if (!sme.payoutIban) throw unprocessable('No payout account on file');
    for (const old of await this.d.store.payoutVerifications.bySme(sme.id)) {
      if (old.status === 'pending_send' || old.status === 'sent') { old.status = 'cancelled'; await this.d.store.payoutVerifications.put(old); }
    }
    const amount = randomInt(1, 100);                  // 0.01 to 0.99 EGP
    const id = this.d.store.newId();
    const v: PayoutVerification = {
      id, smeId: sme.id, iban: sme.payoutIban, code: `LFV-${randomCode(6)}`, amountHash: amountHash(id, amount),
      amountEnc: this.d.cipher.encrypt(String(amount)), status: 'pending_send', attempts: 0, createdAt: now(),
    };
    await this.d.store.payoutVerifications.put(v);
    await this.d.store.audit.append({ actor, action: 'payout_verification.started', entity: 'sme', entityId: sme.id, details: { code: v.code, ibanLast4: v.iban.slice(-4) } });
    return v;
  }

  /** Sends waiting test transfers (until payout batches exist in step 6, one transfer each). */
  async sendPendingVerifications(): Promise<{ sent: number; failed: number }> {
    let sent = 0; let failed = 0;
    for (const v of await this.d.store.payoutVerifications.byStatus('pending_send')) {
      const sme = await this.d.store.smes.get(v.smeId);
      if (!sme) continue;
      const res = await this.d.payments.submitTransfer({
        reference: v.code, debit: { kind: 'tadfuq_account', account: 'operating' }, creditIban: v.iban,
        beneficiaryName: sme.payoutAccountHolder ?? sme.legalName, amountPiastres: Number(this.d.cipher.decrypt(v.amountEnc)),
        narrative: v.code, executionDate: this.d.today(),
      });
      if (res.status !== 'accepted') { failed++; continue; }
      v.status = 'sent'; v.providerRef = res.providerRef; v.sentAt = now();
      v.expiresAt = new Date(Date.now() + this.d.policy.payoutVerificationValidDays * 86_400_000).toISOString();
      await this.d.store.payoutVerifications.put(v);
      await this.d.store.audit.append({ actor: 'system:jobs', action: 'payout_verification.sent', entity: 'sme', entityId: v.smeId, details: { code: v.code } });
      await this.notifyCompany(v.smeId,
        `Tadfuq: a test transfer under EGP 1 with reference ${v.code} is on its way to your account ending ${v.iban.slice(-4)}. Enter the exact amount in Tadfuq within 7 days.`,
        `تدفق: تحويل اختباري أقل من جنيه بالمرجع ${v.code} في الطريق إلى حسابك المنتهي بـ ${v.iban.slice(-4)}. أدخل المبلغ في تدفق خلال 7 أيام.`);
      sent++;
    }
    return { sent, failed };
  }

  async confirmPayoutAmount(sme: Sme, p: Principal, amountText: string) {
    const v = (await this.d.store.payoutVerifications.bySme(sme.id))[0];
    if (!v || v.status !== 'sent') throw conflict(v?.status === 'pending_send' ? 'The test transfer has not been sent yet' : 'There is no test transfer waiting for its amount');
    if (v.expiresAt && Date.parse(v.expiresAt) < Date.now()) {
      v.status = 'failed'; await this.d.store.payoutVerifications.put(v);
      throw new AppError(410, 'verification_expired', 'The 7 days to enter the amount have passed. Contact Tadfuq for a new test transfer');
    }
    const m = /^0?\.(\d{2})$/.exec(amountText.trim());
    const piastres = m ? Number(m[1]) : NaN;
    if (!Number.isInteger(piastres) || piastres < 1) throw unprocessable('Enter the amount as it shows on your statement, for example 0.37');
    if (!safeEqual(v.amountHash, amountHash(v.id, piastres))) {
      v.attempts++;
      if (v.attempts >= this.d.policy.payoutVerificationAttempts) v.status = 'failed';
      await this.d.store.payoutVerifications.put(v);
      await this.d.store.audit.append({ actor: p.subject, action: 'payout_verification.wrong_amount', entity: 'sme', entityId: sme.id, details: { attempts: v.attempts } });
      throw unprocessable(v.status === 'failed' ? 'Too many wrong amounts. Contact Tadfuq for a new test transfer'
        : `That is not the amount. ${this.d.policy.payoutVerificationAttempts - v.attempts} attempt(s) left`);
    }
    v.status = 'verified';
    await this.d.store.payoutVerifications.put(v);
    await this.d.store.audit.append({ actor: p.subject, action: 'payout_verification.verified', entity: 'sme', entityId: sme.id, details: { code: v.code } });
    return this.payoutStatus(sme.id);
  }

  /** What the customer and staff see: never the amount. */
  async payoutStatus(smeId: string) {
    const v = (await this.d.store.payoutVerifications.bySme(smeId))[0];
    if (!v) return { status: 'none' as const };
    return {
      status: v.status, code: v.code, ibanLast4: v.iban.slice(-4), sentAt: v.sentAt, expiresAt: v.expiresAt,
      attemptsLeft: Math.max(0, this.d.policy.payoutVerificationAttempts - v.attempts),
      simulatedAmount: this.d.showSimulated && v.status === 'sent' ? (Number(this.d.cipher.decrypt(v.amountEnc)) / 100).toFixed(2) : undefined,
    };
  }

  // --- Step 3: documents ----------------------------------------------------------------------------
  async uploadDocument(sme: Sme, p: Principal, input: { docType: DocumentType; fileName: string; contentType: SmeDocument['contentType']; dataBase64: string; issuedOn?: string }) {
    const data = Buffer.from(input.dataBase64, 'base64');
    if (!data.length) throw unprocessable('The file is empty');
    if (data.length > this.d.policy.maxDocumentBytes) throw unprocessable('Files can be up to 5 MB');
    if (input.contentType === 'text/csv' && input.docType !== 'bank_statement') throw unprocessable('CSV files are accepted for bank statements only');
    if (sniff(data) !== input.contentType) throw unprocessable('The file is not a PDF, JPG, PNG or CSV, or its type does not match');
    const today = this.d.today();
    if (input.docType === 'commercial_register') {
      if (!input.issuedOn) throw unprocessable('Give the date the commercial register extract was issued');
      if (input.issuedOn > today) throw unprocessable('The issue date is in the future');
      if (daysBetween(input.issuedOn, today) > this.d.policy.commercialRegisterMaxAgeDays) {
        throw unprocessable('The commercial register extract must be issued within the last 3 months');
      }
    }
    const doc: SmeDocument = {
      id: this.d.store.newId(), smeId: sme.id, docType: input.docType, fileName: input.fileName.slice(0, 200),
      contentType: input.contentType, sizeBytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
      storageKey: '', issuedOn: input.issuedOn, uploadedBy: p.subject, uploadedAt: now(), superseded: false,
    };
    doc.storageKey = `smes/${sme.id}/documents/${doc.id}`;
    await this.d.storage.put(doc.storageKey, data);
    await this.d.store.transaction(async () => {
      if (!MULTIPLE.includes(input.docType)) {
        for (const old of await this.d.store.documents.bySme(sme.id)) {
          if (old.docType === input.docType && !old.superseded) { old.superseded = true; await this.d.store.documents.put(old); }
        }
      }
      await this.d.store.documents.put(doc);
      await this.d.store.audit.append({ actor: p.subject, action: 'document.uploaded', entity: 'sme', entityId: sme.id,
        details: { documentId: doc.id, docType: doc.docType, sha256: doc.sha256, sizeBytes: doc.sizeBytes } });
    });
    return doc;
  }

  /** Returns the file; every opening is recorded in the audit log. */
  async openDocument(docId: string, p: Principal) {
    const doc = await this.d.store.documents.get(docId);
    if (!doc) throw notFound('Document');
    const data = await this.d.storage.get(doc.storageKey);
    if (createHash('sha256').update(data).digest('hex') !== doc.sha256) throw new AppError(500, 'document_corrupt', 'The stored file does not match its fingerprint');
    await this.d.store.audit.append({ actor: p.subject, action: 'document.viewed', entity: 'sme', entityId: doc.smeId, details: { documentId: doc.id, docType: doc.docType } });
    return { doc, data };
  }

  // --- Step 4: owners and controllers --------------------------------------------------------------------
  async setOwners(sme: Sme, p: Principal, input: OwnerInput[]) {
    if (sme.status !== 'draft') throw conflict('The owners list is locked after submitting. Contact Tadfuq to record a change');
    const today = this.d.today();
    const owners: SmeOwner[] = input.map((o, i) => {
      const where = `Person ${i + 1} (${o.fullName})`;
      if (!o.roles.length) throw unprocessable(`${where}: choose at least one role`);
      const shareBps = Math.round(o.sharePercent * 100);
      if (Math.abs(shareBps / 100 - o.sharePercent) > 1e-9) throw unprocessable(`${where}: share can have at most 2 decimals`);
      if (o.roles.includes('shareholder') !== shareBps > 0) throw unprocessable(`${where}: shareholders have a share above 0%, and only shareholders`);
      if (o.dateOfBirth >= today) throw unprocessable(`${where}: date of birth is not valid`);
      if (o.idType === 'national_id') {
        const info = parseNationalId(o.idNumber);
        if (!info) throw unprocessable(`${where}: the national ID number is not valid (14 digits)`);
        if (info.dateOfBirth !== o.dateOfBirth) throw unprocessable(`${where}: the date of birth does not match the national ID`);
        if (o.nationality !== 'EG') throw unprocessable(`${where}: Egyptian national ID holders have nationality EG`);
      } else if (!/^[A-Z0-9]{6,12}$/i.test(o.idNumber)) {
        throw unprocessable(`${where}: the passport number is not valid`);
      }
      return {
        id: this.d.store.newId(), smeId: sme.id, fullName: o.fullName.trim(), nationality: o.nationality.toUpperCase(), idType: o.idType,
        idNumberEnc: this.d.cipher.encrypt(o.idNumber), idLast4: o.idNumber.slice(-4), dateOfBirth: o.dateOfBirth, shareBps,
        roles: [...new Set(o.roles)], pep: o.pep, reviewStatus: 'pending', createdAt: now(),
      };
    });
    const total = owners.reduce((a, o) => a + o.shareBps, 0);
    if (total > 10_000) throw unprocessable(`Declared shares add up to ${total / 100}%, more than 100%`);
    await this.d.store.owners.replaceForSme(sme.id, owners);
    await this.d.store.audit.append({ actor: p.subject, action: 'owners.declared', entity: 'sme', entityId: sme.id,
      details: { people: owners.length, totalShareBps: total, pep: owners.some((o) => o.pep) } });
    return { owners: owners.map(ownerView), totalSharePercent: total / 100 };
  }

  // --- Step 5: the signatory's identity ---------------------------------------------------------------
  async verifyIdentity(sme: Sme, p: Principal, input: { nationalId: string; fullName: string; frontJpegBase64: string; backJpegBase64: string; selfieJpegBase64: string }) {
    const info = parseNationalId(input.nationalId);
    if (!info) throw unprocessable('The national ID number is not valid (14 digits)');
    const since = Date.now() - 24 * 3600_000;
    const recent = (await this.d.store.identityChecks.bySme(sme.id)).filter((c) => c.subject === p.subject && Date.parse(c.createdAt) > since);
    if (recent.some((c) => c.status === 'verified')) throw conflict('Your identity is already verified');
    if (recent.length >= this.d.policy.identityAttemptsPer24h) throw new AppError(429, 'too_many_attempts', 'You have used the 3 attempts for today. Try again tomorrow');
    const r = await this.d.identity.verifyNationalId(p.subject, input);
    const check = {
      id: this.d.store.newId(), smeId: sme.id, subject: p.subject, fullName: input.fullName, nationalIdLast4: input.nationalId.slice(-4),
      dateOfBirth: info.dateOfBirth, status: r.status, reason: r.reason, providerRef: r.providerRef, createdAt: now(),
    };
    await this.d.store.identityChecks.put(check);
    await this.d.store.audit.append({ actor: p.subject, action: 'identity.checked', entity: 'sme', entityId: sme.id,
      details: { status: r.status, providerRef: r.providerRef, nationalIdLast4: check.nationalIdLast4 } });
    return { status: check.status, reason: check.reason, dateOfBirth: check.dateOfBirth, attemptsLeft: this.d.policy.identityAttemptsPer24h - recent.length - 1 };
  }

  // --- Summary and submit ------------------------------------------------------------------------------
  async application(sme: Sme) {
    const [docs, owners, checks, payout, users] = await Promise.all([
      this.d.store.documents.bySme(sme.id), this.d.store.owners.bySme(sme.id), this.d.store.identityChecks.bySme(sme.id),
      this.payoutStatus(sme.id), this.d.store.companyUsers.bySme(sme.id),
    ]);
    const current = docs.filter((d) => !d.superseded);
    const missing = REQUIRED_DOCUMENTS.filter((t) => !current.some((d) => d.docType === t));
    const cr = current.find((d) => d.docType === 'commercial_register');
    const crStale = cr?.issuedOn ? daysBetween(cr.issuedOn, this.d.today()) > this.d.policy.commercialRegisterMaxAgeDays : false;
    const totalBps = owners.reduce((a, o) => a + o.shareBps, 0);
    const signatories = new Set(users.filter((u) => u.status === 'active' && (u.role === 'owner' || u.role === 'signatory')).map((u) => u.subject));
    const verified = checks.find((c) => c.status === 'verified' && signatories.has(c.subject));
    const steps = {
      eta: { done: Boolean(sme.etaProfile), ...sme.etaProfile, proposedLimit: sme.etaProfile && toEgp(sme.etaProfile.proposedLimitPiastres) },
      payoutAccount: { done: Boolean(sme.payoutIban), bank: sme.payoutBank, ibanLast4: sme.payoutIban?.slice(-4), verification: payout },
      documents: { done: !missing.length && !crStale, missing, commercialRegisterExpired: crStale, files: current.map(docView) },
      owners: { done: owners.length > 0 && totalBps === 10_000 && owners.some((o) => o.roles.includes('signatory') || o.roles.includes('director') || o.roles.includes('manager')),
        totalSharePercent: totalBps / 100, people: owners.map(ownerView) },
      identity: { done: Boolean(verified), latest: checks[0] && { status: checks[0].status, reason: checks[0].reason, at: checks[0].createdAt } },
    };
    const blocking = Object.entries(steps).filter(([, s]) => !s.done).map(([k]) => k);
    return { smeId: sme.id, legalName: sme.legalName, taxRegistrationNo: sme.taxRegistrationNo, status: sme.status,
      submittedAt: sme.submittedAt, decisionNote: sme.status === 'declined' ? sme.decisionNote : undefined,
      steps, canSubmit: sme.status === 'draft' && !blocking.length, blocking };
  }

  async submit(sme: Sme, p: Principal) {
    if (sme.status !== 'draft') throw conflict(`The application is already ${sme.status.replace('_', ' ')}`);
    const app = await this.application(sme);
    if (!app.canSubmit) throw unprocessable(`Finish these steps first: ${app.blocking.join(', ')}`);
    sme.status = 'in_review';
    sme.submittedAt = now();
    await this.d.store.transaction(async () => {
      await this.d.store.smes.put(sme);
      await this.d.store.audit.append({ actor: p.subject, action: 'application.submitted', entity: 'sme', entityId: sme.id, details: {} });
    });
    await this.notifyCompany(sme.id,
      `Tadfuq: we received the application for ${sme.legalName}. Reviews usually take one business day; we will text you the outcome.`,
      `تدفق: استلمنا طلب ${sme.legalName}. تستغرق المراجعة عادة يوم عمل واحد وسنرسل لك النتيجة.`);
    return this.application(sme);
  }

  // --- Team --------------------------------------------------------------------------------------------
  async listUsers(smeId: string) { return (await this.d.store.companyUsers.bySme(smeId)).filter((u) => u.status !== 'removed').map(userView); }

  async invite(sme: Sme, p: Principal, input: { phone: string; fullName: string; email?: string; role: CompanyRole }) {
    if (!EGYPT_MOBILE.test(input.phone)) throw unprocessable('Enter an Egyptian mobile number in the form +2010XXXXXXXX');
    const users = await this.d.store.companyUsers.bySme(sme.id);
    if (users.some((u) => u.phone === input.phone && u.status !== 'removed')) throw conflict('This person is already a user or invited');
    const u: CompanyUser = {
      id: this.d.store.newId(), smeId: sme.id, phone: input.phone, fullName: input.fullName, email: input.email, role: input.role,
      status: 'invited', invitedBy: p.subject, createdAt: now(), updatedAt: now(),
    };
    await this.d.store.companyUsers.put(u);
    await this.d.store.audit.append({ actor: p.subject, action: 'company_user.invited', entity: 'sme', entityId: sme.id, details: { userId: u.id, role: u.role, phoneLast4: u.phone.slice(-4) } });
    await this.d.sms.send({ to: u.phone, purpose: 'notice',
      text: `Tadfuq: ${p.name ?? 'A colleague'} invited you to ${sme.legalName} as ${u.role.replace('_', ' ')}. Sign up or sign in with this mobile number to join. / تمت دعوتك إلى ${sme.legalName} على تدفق.` });
    return userView(u);
  }

  async changeRole(sme: Sme, p: Principal, userId: string, role: CompanyRole) {
    const u = await this.member(sme.id, userId);
    if (u.role === 'owner' && role !== 'owner') await this.mustKeepAnOwner(sme.id, u.id);
    const from = u.role;
    u.role = role; u.updatedAt = now();
    await this.d.store.companyUsers.put(u);
    await this.d.store.audit.append({ actor: p.subject, action: 'company_user.role_changed', entity: 'sme', entityId: sme.id, details: { userId, from, to: role } });
    await this.notifyCompany(sme.id, `Tadfuq: ${u.fullName}'s role at ${sme.legalName} is now ${role.replace('_', ' ')}.`, `تدفق: تم تغيير دور ${u.fullName} في ${sme.legalName}.`);
    return userView(u);
  }

  async removeUser(sme: Sme, p: Principal, userId: string) {
    const u = await this.member(sme.id, userId);
    if (u.role === 'owner') await this.mustKeepAnOwner(sme.id, u.id);
    u.status = 'removed'; u.updatedAt = now();
    await this.d.store.companyUsers.put(u);
    await this.d.store.audit.append({ actor: p.subject, action: 'company_user.removed', entity: 'sme', entityId: sme.id, details: { userId } });
    await this.notifyCompany(sme.id, `Tadfuq: ${u.fullName} no longer has access to ${sme.legalName}.`, `تدفق: لم يعد لـ ${u.fullName} وصول إلى ${sme.legalName}.`);
    return { removed: userId };
  }

  private async member(smeId: string, userId: string) {
    const u = await this.d.store.companyUsers.get(userId);
    if (!u || u.smeId !== smeId || u.status === 'removed') throw notFound('User');
    return u;
  }

  private async mustKeepAnOwner(smeId: string, exceptUserId: string) {
    const others = (await this.d.store.companyUsers.bySme(smeId)).filter((x) => x.role === 'owner' && x.status === 'active' && x.id !== exceptUserId);
    if (!others.length) throw conflict('A company must keep at least one active owner');
  }

  /** Every active user of the company gets account notices (manual, section 11). */
  async notifyCompany(smeId: string, en: string, ar: string) {
    for (const u of await this.d.store.companyUsers.bySme(smeId)) {
      if (u.status === 'active') await this.d.sms.send({ to: u.phone, text: `${en}\n${ar}`, purpose: 'notice' }).catch(() => undefined);
    }
  }
}

export const ownerView = (o: SmeOwner) => ({
  id: o.id, fullName: o.fullName, nationality: o.nationality, idType: o.idType, idLast4: o.idLast4, dateOfBirth: o.dateOfBirth,
  sharePercent: o.shareBps / 100, roles: o.roles, pep: o.pep, reviewStatus: o.reviewStatus,
});
export const docView = (d: SmeDocument) => ({
  id: d.id, docType: d.docType, fileName: d.fileName, contentType: d.contentType, sizeBytes: d.sizeBytes, issuedOn: d.issuedOn, uploadedAt: d.uploadedAt,
});
export const userView = (u: CompanyUser) => ({
  id: u.id, fullName: u.fullName, phoneLast4: u.phone.slice(-4), email: u.email, role: u.role, status: u.status, joined: Boolean(u.subject),
});

const now = () => new Date().toISOString();
const otpHash = (phone: string, code: string) => createHash('sha256').update(`signup:${phone}:${code}`).digest('hex');
const amountHash = (id: string, piastres: number) => createHash('sha256').update(`lfv:${id}:${piastres}`).digest('hex');
const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const randomCode = (n: number) => Array.from({ length: n }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[randomInt(0, 32)]).join('');
function sniff(b: Buffer): SmeDocument['contentType'] | undefined {
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  // CSV: valid UTF-8 text with separators and line breaks, no binary bytes.
  const text = b.toString('utf8');
  if (!text.includes('\uFFFD') && !b.includes(0) && /[,;]/.test(text) && /\n/.test(text)) return 'text/csv';
  return undefined;
}
