import { createHash } from 'node:crypto';
import type { EmailSender } from '../../adapters/email.js';
import type { ESignatureProvider, SignatureError } from '../../adapters/esign.js';
import type { SmsSender } from '../../adapters/sms.js';
import type { Principal } from '../../auth/authenticate.js';
import type { CreditPolicy } from '../../config/index.js';
import type { AssignmentNotice, BuyerRole, BuyerUser, Counterparty, FactoringRequest, Invoice } from '../../domain/types.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { canonical, type Store } from '../../repositories/store.js';
import { netAmount } from '../credit/scoring.js';

export interface BuyerDeps {
  store: Store;
  esign: ESignatureProvider;
  sms: SmsSender;
  email: EmailSender;
  policy: CreditPolicy;
  collectionAccount: { bank: string; iban: string; name: string };
  today: () => string;
  /** Texts every active user of an SME. */
  notifySme: (smeId: string, en: string, ar: string) => Promise<void>;
}

const EGYPT_MOBILE = /^\+201[0125]\d{8}$/;
const LIVE: FactoringRequest['status'][] = ['accepted', 'in_batch', 'disbursed', 'defaulted'];

/**
 * Buyer Portal (collection route 1) and notices of assignment.
 *
 * A buyer is invited by an SME that sells to it (or by Tadfuq), its people sign
 * up with their mobile number, its admin signs the Buyer Portal terms, and
 * Tadfuq verifies it. A registered buyer confirms invoices offered for
 * financing on route 1, sees what it owes Tadfuq and where to pay, and
 * acknowledges notices of assignment. Unregistered buyers are notified by SMS,
 * email or courier.
 */
export class BuyerService {
  constructor(private readonly d: BuyerDeps) {}

  // --- Invitation and registration -------------------------------------------------------------------
  async invite(by: Principal, counterpartyId: string, input: { fullName: string; phone: string; email?: string }, viaSmeId?: string) {
    const buyer = await this.buyer(counterpartyId);
    if (!EGYPT_MOBILE.test(input.phone)) throw unprocessable('Enter an Egyptian mobile number in the form +2010XXXXXXXX');
    if (viaSmeId && !(await this.d.store.invoices.byCounterparty(counterpartyId)).some((i) => i.smeId === viaSmeId)) {
      throw new AppError(403, 'forbidden', 'You can only invite buyers you have invoiced');
    }
    const users = await this.d.store.buyerUsers.byCounterparty(counterpartyId);
    if (users.some((u) => u.phone === input.phone && u.status !== 'removed')) throw conflict('This person is already invited to the Buyer Portal');
    const now = new Date().toISOString();
    const u: BuyerUser = { id: this.d.store.newId(), counterpartyId, phone: input.phone, fullName: input.fullName, email: input.email,
      role: users.some((x) => x.role === 'buyer_admin' && x.status !== 'removed') ? 'buyer_approver' : 'buyer_admin',
      status: 'invited', invitedBy: by.subject, createdAt: now, updatedAt: now };
    await this.d.store.buyerUsers.put(u);
    if (!buyer.buyerPortalStatus || buyer.buyerPortalStatus === 'not_registered') buyer.buyerPortalStatus = 'invited';
    buyer.contact = { ...buyer.contact, name: buyer.contact?.name ?? input.fullName, phone: buyer.contact?.phone ?? input.phone, email: buyer.contact?.email ?? input.email };
    await this.d.store.counterparties.put(buyer);
    await this.d.store.audit.append({ actor: by.subject, action: 'buyer.invited', entity: 'counterparty', entityId: buyer.id,
      details: { userId: u.id, role: u.role, viaSmeId, phoneLast4: u.phone.slice(-4) } });
    await this.d.sms.send({ to: u.phone, purpose: 'notice',
      text: `Tadfuq: you are invited to the Tadfuq Buyer Portal for ${buyer.legalName}. Sign up with this mobile number to confirm invoices from your suppliers. / تمت دعوتك إلى بوابة المشترين في تدفق لـ ${buyer.legalName}.` });
    return userView(u);
  }

  /** Invitations to this verified mobile number become Buyer Portal access. */
  async claimInvitations(subject: string, phone?: string): Promise<string[]> {
    if (!phone) return [];
    const out: string[] = [];
    for (const inv of await this.d.store.buyerUsers.invitedByPhone(phone)) {
      inv.subject = subject; inv.status = 'active'; inv.updatedAt = new Date().toISOString();
      await this.d.store.buyerUsers.put(inv);
      await this.d.store.audit.append({ actor: subject, action: 'buyer_user.joined', entity: 'counterparty', entityId: inv.counterpartyId, details: { role: inv.role } });
      out.push(inv.counterpartyId);
    }
    return out;
  }

  /** What the buyer agrees to: pay Tadfuq for invoices assigned to it, confirm honestly, no set-off. */
  terms(buyer: Counterparty) {
    const a = this.d.collectionAccount;
    const terms = {
      version: this.d.policy.operations.buyerTermsVersion,
      buyer: { name: buyer.legalName, taxRegistrationNo: buyer.taxRegistrationNo },
      undertakings: [
        'For every invoice Tadfuq tells us is assigned to it, we pay Tadfuq only, to the account below, in full and on the due date.',
        'We confirm an invoice only if the goods or services were delivered and accepted and we have no dispute or claim on it.',
        'We will not set off other amounts against assigned invoices, and will tell Tadfuq at once of any credit note or dispute.',
        'Tadfuq may keep and use our data for these purposes, in Egypt, under Law 151 of 2020.',
      ],
      undertakingsAr: [
        'عن كل فاتورة تخطرنا تدفق بأنها محالة إليها، ندفع لتدفق وحدها، على الحساب أدناه، بالكامل وفي تاريخ الاستحقاق.',
        'لا نؤكد فاتورة إلا إذا تم تسليم البضائع أو الخدمات وقبولها ولا يوجد لدينا نزاع أو مطالبة بشأنها.',
        'لا نجري مقاصة لأي مبالغ أخرى مقابل الفواتير المحالة، ونخطر تدفق فورًا بأي إشعار دائن أو نزاع.',
        'يجوز لتدفق الاحتفاظ ببياناتنا واستخدامها لهذه الأغراض، داخل مصر، وفقًا للقانون رقم 151 لسنة 2020.',
      ],
      payTo: { bank: a.bank, iban: a.iban, accountName: a.name },
    };
    return { terms, hash: createHash('sha256').update(JSON.stringify(canonical(terms))).digest('hex') };
  }

  async startTerms(p: Principal, counterpartyId: string) {
    const buyer = await this.buyer(counterpartyId);
    if (buyer.buyerPortalStatus === 'registered') throw conflict('This buyer is already registered');
    if (!p.phone) throw unprocessable('Your account has no verified mobile number');
    const t = this.terms(buyer);
    const s = await this.d.esign.start({ signerId: p.subject, signerPhone: p.phone, signerName: p.name ?? p.subject, documentHash: t.hash, title: `Tadfuq Buyer Portal terms – ${buyer.legalName}` });
    return { sessionId: s.sessionId, expiresAt: s.expiresAt, documentHash: t.hash, terms: t.terms };
  }

  async signTerms(p: Principal, counterpartyId: string, sessionId: string, code: string) {
    const buyer = await this.buyer(counterpartyId);
    const t = this.terms(buyer);
    let ev;
    try { ev = await this.d.esign.complete(sessionId, code); }
    catch (e) { throw new AppError(422, (e as SignatureError).code ?? 'signature_failed', (e as Error).message); }
    if (ev.documentHash !== t.hash) throw conflict('The signed document does not match the current terms. Start again');
    buyer.buyerTerms = { documentHash: t.hash, signatureRef: ev.signatureRef, signedBy: p.subject, signedAt: ev.signedAt, version: t.terms.version };
    buyer.buyerPortalStatus = 'pending_verification';
    await this.d.store.counterparties.put(buyer);
    await this.d.store.audit.append({ actor: p.subject, action: 'buyer.terms_signed', entity: 'counterparty', entityId: buyer.id, details: { signatureRef: ev.signatureRef, documentHash: t.hash } });
    return this.profile(buyer.id);
  }

  /** Tadfuq checks the buyer (identity of the signer, authority, account) and opens route 1. */
  async verify(staff: Principal, counterpartyId: string, decision: 'approve' | 'reject', note: string) {
    const buyer = await this.buyer(counterpartyId);
    if (buyer.buyerPortalStatus !== 'pending_verification') throw conflict(`This buyer is ${buyer.buyerPortalStatus ?? 'not_registered'}, not waiting for verification`);
    if (buyer.buyerTerms?.signedBy === staff.subject) throw new AppError(403, 'four_eyes', 'You cannot verify terms you signed');
    buyer.buyerPortalStatus = decision === 'approve' ? 'registered' : 'invited';
    if (decision === 'reject') buyer.buyerTerms = undefined;
    await this.d.store.counterparties.put(buyer);
    await this.d.store.audit.append({ actor: staff.subject, action: decision === 'approve' ? 'buyer.registered' : 'buyer.registration_rejected', entity: 'counterparty', entityId: buyer.id, details: { note } });
    await this.notifyBuyer(buyer, decision === 'approve'
      ? `Tadfuq: ${buyer.legalName} is now registered on the Buyer Portal. Your suppliers can finance your invoices with you paying Tadfuq directly.`
      : `Tadfuq: we could not complete the Buyer Portal registration of ${buyer.legalName}: ${note}. Please sign the terms again.`);
    return this.profile(buyer.id);
  }

  async profile(counterpartyId: string) {
    const b = await this.buyer(counterpartyId);
    const users = (await this.d.store.buyerUsers.byCounterparty(b.id)).filter((u) => u.status !== 'removed');
    return { id: b.id, legalName: b.legalName, taxRegistrationNo: b.taxRegistrationNo, status: b.buyerPortalStatus ?? 'not_registered',
      termsSigned: b.buyerTerms && { at: b.buyerTerms.signedAt, version: b.buyerTerms.version }, payTo: this.d.collectionAccount, users: users.map(userView) };
  }

  async addUser(p: Principal, counterpartyId: string, input: { fullName: string; phone: string; email?: string; role: BuyerRole }) {
    const buyer = await this.buyer(counterpartyId);
    if (!EGYPT_MOBILE.test(input.phone)) throw unprocessable('Enter an Egyptian mobile number in the form +2010XXXXXXXX');
    if ((await this.d.store.buyerUsers.byCounterparty(buyer.id)).some((u) => u.phone === input.phone && u.status !== 'removed')) throw conflict('Already a user');
    const now = new Date().toISOString();
    const u: BuyerUser = { id: this.d.store.newId(), counterpartyId: buyer.id, phone: input.phone, fullName: input.fullName, email: input.email, role: input.role,
      status: 'invited', invitedBy: p.subject, createdAt: now, updatedAt: now };
    await this.d.store.buyerUsers.put(u);
    await this.d.store.audit.append({ actor: p.subject, action: 'buyer_user.invited', entity: 'counterparty', entityId: buyer.id, details: { userId: u.id, role: u.role } });
    await this.d.sms.send({ to: u.phone, purpose: 'notice', text: `Tadfuq: you are invited to the Buyer Portal for ${buyer.legalName}. Sign up or sign in with this mobile number.` });
    return userView(u);
  }

  // --- Route 1: confirming invoices ----------------------------------------------------------------------
  /** Invoices waiting for this buyer's answer, and invoices assigned to Tadfuq that the buyer must pay. */
  async worklist(counterpartyId: string) {
    const buyer = await this.buyer(counterpartyId);
    const invoices = await this.d.store.invoices.byCounterparty(buyer.id);
    const byId = new Map(invoices.map((i) => [i.id, i]));
    const requests = new Map<string, FactoringRequest>();
    for (const inv of invoices) for (const r of await this.d.store.factoring.byInvoice(inv.id)) requests.set(r.id, r);
    const noticesSent = new Set((await this.d.store.notices.byCounterparty(buyer.id)).map((n) => n.requestId));
    const toConfirm = []; const toPay = [];
    for (const r of requests.values()) {
      const confirmations = await this.d.store.confirmations.byRequest(r.id);
      const smeName = (await this.d.store.smes.get(r.smeId))?.legalName;
      for (const id of r.invoiceIds.filter((x) => byId.has(x))) {
        const inv = byId.get(id)!;
        const line = { requestId: r.id, reference: r.reference, supplier: smeName, invoiceId: inv.id, invoiceNumber: inv.internalId, etaUuid: inv.etaUuid,
          amountPiastres: await this.netOf(inv), issuedAt: inv.issuedAt.slice(0, 10), dueDate: inv.dueDate };
        if (r.status === 'offered' && r.collectionRoute === 'buyer_direct' && Date.parse(r.offerExpiresAt) > Date.now()) {
          const c = confirmations.find((x) => x.invoiceId === id);
          toConfirm.push({ ...line, answer: c?.status, offerExpiresAt: r.offerExpiresAt });
        } else if ([...LIVE, 'settled'].includes(r.status) && (r.collectionRoute !== 'undisclosed' || noticesSent.has(r.id))) {
          toPay.push({ ...line, status: inv.paidAt ? 'paid' : r.status === 'defaulted' ? 'overdue' : 'due', paidAt: inv.paidAt, payTo: this.d.collectionAccount, quote: r.reference });
        }
      }
    }
    return { buyer: buyer.legalName, status: buyer.buyerPortalStatus ?? 'not_registered', toConfirm, toPay };
  }

  async answer(p: Principal, counterpartyId: string, requestId: string, invoiceId: string, answer: 'confirmed' | 'disputed', note?: string) {
    const buyer = await this.buyer(counterpartyId);
    if (buyer.buyerPortalStatus !== 'registered') throw conflict('The buyer must be registered to confirm invoices');
    const req = await this.d.store.factoring.get(requestId);
    if (!req || req.collectionRoute !== 'buyer_direct') throw notFound('Offer');
    if (req.status !== 'offered' || Date.parse(req.offerExpiresAt) < Date.now()) throw conflict('This offer is no longer open');
    const inv = await this.d.store.invoices.get(invoiceId);
    if (!inv || !req.invoiceIds.includes(invoiceId) || inv.counterpartyId !== buyer.id) throw notFound('Invoice');
    if (answer === 'disputed' && !note) throw unprocessable('Say what is disputed');
    await this.d.store.confirmations.put({ id: this.d.store.newId(), invoiceId, counterpartyId: buyer.id, requestId, status: answer, note,
      decidedBy: p.subject, decidedAt: new Date().toISOString() });
    await this.d.store.audit.append({ actor: p.subject, action: `buyer.invoice_${answer}`, entity: 'factoring_request', entityId: req.id, details: { invoiceId, note } });
    const label = inv.internalId ?? inv.etaUuid;
    if (answer === 'disputed') {
      req.status = 'declined';
      await this.d.store.factoring.put(req);
      await this.d.notifySme(req.smeId, `Tadfuq: ${buyer.legalName} disputed invoice ${label} (${note}). The offer ${req.reference} is closed.`,
        `تدفق: اعترض ${buyer.legalName} على الفاتورة ${label} (${note}). تم إغلاق العرض ${req.reference}.`);
    } else {
      const confirmed = new Set((await this.d.store.confirmations.byRequest(req.id)).filter((c) => c.status === 'confirmed').map((c) => c.invoiceId));
      if (req.invoiceIds.every((id) => confirmed.has(id))) {
        await this.d.notifySme(req.smeId, `Tadfuq: your buyers confirmed every invoice in offer ${req.reference}. Sign it now to get paid.`,
          `تدفق: أكد المشترون جميع فواتير العرض ${req.reference}. وقّع الآن لاستلام التمويل.`);
      }
    }
    return this.worklist(buyer.id);
  }

  // --- Notices of assignment ---------------------------------------------------------------------------
  /** Sends every notice that is due: route 2 notified at payout, any route at default or acceleration. */
  async sendDueNotices(): Promise<{ sent: number; awaitingCourier: number }> {
    let sent = 0; let awaitingCourier = 0;
    for (const req of await this.d.store.factoring.byStatus(['disbursed', 'defaulted'])) {
      if (!req.noticeDue) continue;
      const reason: AssignmentNotice['reason'] = req.status === 'defaulted' ? 'default' : req.acceleratedAt ? 'acceleration' : 'payout';
      const invoices = (await Promise.all(req.invoiceIds.map((id) => this.d.store.invoices.get(id)))).filter((i): i is Invoice => Boolean(i));
      const existing = await this.d.store.notices.byRequest(req.id);
      for (const buyerId of new Set(invoices.map((i) => i.counterpartyId))) {
        if (existing.some((n) => n.counterpartyId === buyerId && n.reason === reason)) continue;
        const buyer = (await this.d.store.counterparties.get(buyerId))!;
        const n = await this.notice(req, buyer, invoices.filter((i) => i.counterpartyId === buyerId), reason);
        sent++;
        if (n.channels.length === 1 && n.channels[0] === 'courier') awaitingCourier++;
      }
      req.noticeDue = false;
      await this.d.store.factoring.put(req);
    }
    return { sent, awaitingCourier };
  }

  private async notice(req: FactoringRequest, buyer: Counterparty, invoices: Invoice[], reason: AssignmentNotice['reason']) {
    const sme = (await this.d.store.smes.get(req.smeId))!;
    const a = this.d.collectionAccount;
    const lines = await Promise.all(invoices.map(async (i) => ({ invoiceNumber: i.internalId, etaUuid: i.etaUuid, amountPiastres: await this.netOf(i), dueDate: i.dueDate })));
    const why = { payout: 'These invoices were assigned to Tadfuq.', default: 'These invoices were assigned to Tadfuq and the supplier is in default.',
      acceleration: 'These invoices were assigned to Tadfuq and are now collected by Tadfuq.' }[reason];
    const content = {
      title: 'Notice of assignment of receivables / إخطار بحوالة حقوق',
      date: this.d.today(),
      to: { name: buyer.legalName, taxRegistrationNo: buyer.taxRegistrationNo },
      assignor: { name: sme.legalName, taxRegistrationNo: sme.taxRegistrationNo },
      assignee: 'Tadfuq',
      reason, statement: why,
      instruction: `Pay these invoices only to Tadfuq, account ${a.name}, ${a.bank}, IBAN ${a.iban}, quoting ${req.reference}. Payment to the supplier does not discharge the debt.`,
      instructionAr: `يرجى سداد هذه الفواتير إلى تدفق فقط، حساب ${a.name} لدى ${a.bank}، رقم IBAN ${a.iban}، مع ذكر المرجع ${req.reference}. السداد للمورد لا يبرئ الذمة.`,
      reference: req.reference,
      invoices: lines,
      totalPiastres: lines.reduce((s, l) => s + l.amountPiastres, 0),
    };
    const hash = createHash('sha256').update(JSON.stringify(canonical(content))).digest('hex');
    const channels: AssignmentNotice['channels'] = [];
    const smsText = `Tadfuq: notice of assignment ${req.reference}. ${lines.length} invoice(s) from ${sme.legalName} totalling EGP ${egp(content.totalPiastres)} must be paid only to Tadfuq, IBAN ${a.iban}, quoting ${req.reference}. / إخطار حوالة: السداد لتدفق فقط.`;
    if (buyer.buyerPortalStatus === 'registered') {
      channels.push('portal');
      for (const u of (await this.d.store.buyerUsers.byCounterparty(buyer.id)).filter((x) => x.status === 'active')) {
        await this.d.sms.send({ to: u.phone, text: smsText, purpose: 'notice' }).catch(() => undefined);
      }
      channels.push('sms');
    } else {
      if (buyer.contact?.phone) { await this.d.sms.send({ to: buyer.contact.phone, text: smsText, purpose: 'notice' }); channels.push('sms'); }
      if (buyer.contact?.email) {
        await this.d.email.send({ to: buyer.contact.email, subject: `Notice of assignment ${req.reference} – ${sme.legalName}`, purpose: 'notice',
          text: [content.title, content.statement, content.instruction, content.instructionAr, ...lines.map((l) => `${l.invoiceNumber ?? l.etaUuid}: EGP ${egp(l.amountPiastres)}, due ${l.dueDate}`), `Document hash ${hash}`].join('\n') });
        channels.push('email');
      }
    }
    // A notice that must hold up in court also goes by registered courier; with no phone or email it is the only way.
    if (!channels.length || reason !== 'payout') channels.push('courier');
    const n: AssignmentNotice = { id: this.d.store.newId(), requestId: req.id, counterpartyId: buyer.id, reason, content, documentHash: hash, channels,
      status: 'sent', sentAt: new Date().toISOString() };
    await this.d.store.notices.put(n);
    await this.d.store.audit.append({ actor: 'system:jobs', action: 'notice.sent', entity: 'factoring_request', entityId: req.id,
      details: { noticeId: n.id, buyerId: buyer.id, reason, channels, documentHash: hash } });
    return n;
  }

  async acknowledge(p: Principal, counterpartyId: string, noticeId: string) {
    const n = await this.d.store.notices.get(noticeId);
    if (!n || n.counterpartyId !== counterpartyId) throw notFound('Notice');
    if (n.status === 'acknowledged') return n;
    n.status = 'acknowledged'; n.acknowledgedAt = new Date().toISOString(); n.acknowledgedBy = p.subject;
    await this.d.store.notices.put(n);
    await this.d.store.audit.append({ actor: p.subject, action: 'notice.acknowledged', entity: 'factoring_request', entityId: n.requestId, details: { noticeId: n.id } });
    return n;
  }

  async recordCourier(staff: Principal, noticeId: string, courierRef: string) {
    const n = await this.d.store.notices.get(noticeId);
    if (!n) throw notFound('Notice');
    n.courierRef = courierRef;
    await this.d.store.notices.put(n);
    await this.d.store.audit.append({ actor: staff.subject, action: 'notice.couriered', entity: 'factoring_request', entityId: n.requestId, details: { noticeId: n.id, courierRef } });
    return n;
  }

  /** Notices that must go by courier and have no tracking reference yet. */
  async awaitingCourier() {
    return (await this.d.store.notices.all()).filter((n) => n.channels.includes('courier') && !n.courierRef);
  }

  // --- helpers ---------------------------------------------------------------------------------------------
  private async buyer(id: string) {
    const b = await this.d.store.counterparties.get(id);
    if (!b) throw notFound('Buyer');
    return b;
  }

  private async netOf(inv: Invoice) {
    const notes = (await this.d.store.invoices.bySme(inv.smeId)).filter((x) => x.docType !== 'I');
    return netAmount(inv, notes);
  }

  private async notifyBuyer(buyer: Counterparty, text: string) {
    for (const u of (await this.d.store.buyerUsers.byCounterparty(buyer.id)).filter((x) => x.status === 'active')) {
      await this.d.sms.send({ to: u.phone, text, purpose: 'notice' }).catch(() => undefined);
    }
  }
}

const userView = (u: BuyerUser) => ({ id: u.id, fullName: u.fullName, phoneLast4: u.phone.slice(-4), email: u.email, role: u.role, status: u.status, joined: Boolean(u.subject) });
const egp = (p: number) => (p / 100).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
