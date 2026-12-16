import type { CreditBureau } from '../../adapters/bureau.js';
import type { DocumentStorage } from '../../adapters/storage.js';
import type { Principal } from '../../auth/authenticate.js';
import type { CreditPolicy, OnboardingPolicy } from '../../config/index.js';
import type { Approval, CreditReview, Sme } from '../../domain/types.js';
import { analyseStatement, combineAnalyses, parseStatementCsv, StatementFormatError, type StatementAnalysis } from '../../lib/bank-statement.js';
import { addDays, daysBetween } from '../../lib/dates.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import type { KeyValue } from '../../infra/kv.js';
import type { Store } from '../../repositories/store.js';
import type { ApprovalService } from '../approvals/approval-service.js';
import { reviewCompany } from './company-review.js';

export interface CreditReviewDeps {
  store: Store;
  kv: KeyValue;
  bureau: CreditBureau;
  storage: DocumentStorage;
  approvals: ApprovalService;
  credit: CreditPolicy;
  onboarding: OnboardingPolicy;
  today: () => string;
  /** Texts every active user of the company. */
  notify: (smeId: string, en: string, ar: string) => Promise<void>;
  /** False before the factoring licence: the approval text then says financing opens later. */
  financingEnabled?: () => boolean;
}

/**
 * Company credit reviews: the initial decision on an application and the
 * annual review of every facility. A credit officer runs the review (data is
 * gathered automatically) and proposes approve or decline with a limit; the
 * head of credit decides. The decision sets the facility: limit, company
 * score and grade, and the next review date.
 */
export class CreditReviewService {
  constructor(private readonly d: CreditReviewDeps) {
    d.approvals.register('credit.approve', (a, checker) => this.apply(a, checker), (a, checker) => this.returned(a, checker));
  }

  async start(sme: Sme, staff: Principal, kind?: CreditReview['kind']): Promise<CreditReview> {
    const k = kind ?? (sme.status === 'in_review' ? 'initial' : 'annual');
    if (k === 'initial' && sme.status !== 'in_review') throw conflict(`An initial review is for submitted applications; this one is ${sme.status}`);
    if (k !== 'initial' && sme.status !== 'active') throw conflict('Annual and ad-hoc reviews are for active customers');
    const reviews = await this.d.store.creditReviews.bySme(sme.id);
    if (reviews.some((r) => r.status === 'proposed')) throw conflict('A review of this company is waiting for the head of credit');

    const [invoices, docs, owners, payouts] = await Promise.all([
      this.d.store.invoices.bySme(sme.id), this.d.store.documents.bySme(sme.id), this.d.store.owners.bySme(sme.id),
      this.d.store.payoutVerifications.bySme(sme.id),
    ]);
    const bureau = await this.bureauFor(sme, staff.subject);
    const statements = docs.filter((x) => x.docType === 'bank_statement' && !x.superseded);
    const analyses: StatementAnalysis[] = [];
    const unreadable: string[] = [];
    for (const doc of statements.filter((x) => x.contentType === 'text/csv')) {
      try { analyses.push(analyseStatement(parseStatementCsv((await this.d.storage.get(doc.storageKey)).toString('utf8')))); }
      catch (e) { if (e instanceof StatementFormatError) unreadable.push(`${doc.fileName}: ${e.message}`); else throw e; }
    }
    const today = this.d.today();
    const r = reviewCompany({
      sme, invoices, bureau, bank: combineAnalyses(analyses),
      pdfStatements: statements.filter((x) => x.contentType !== 'text/csv').length,
      ownersPep: owners.some((o) => o.pep), payoutVerified: payouts[0]?.status === 'verified',
      today, credit: this.d.credit, onboarding: this.d.onboarding,
    });
    for (const u of unreadable) r.flags.push(`Statement not readable: ${u}`);
    // Document refresh at the annual review: a recent register extract and recent statements.
    if (k !== 'initial') {
      const cr = docs.find((x) => x.docType === 'commercial_register' && !x.superseded);
      if (!cr?.issuedOn || daysBetween(cr.issuedOn, today) > this.d.onboarding.commercialRegisterMaxAgeDays) r.flags.push('Ask for a commercial register extract issued in the last 3 months');
      if (!statements.some((x) => daysBetween(x.uploadedAt.slice(0, 10), today) <= 90)) r.flags.push('Ask for bank statements of the last 6 months');
    }

    const review: CreditReview = {
      id: this.d.store.newId(), smeId: sme.id, kind: k, status: 'draft', policyVersion: this.d.credit.engineVersion,
      inputs: r.inputs, sellerScore: r.sellerScore, sellerGrade: r.sellerGrade, scoreBreakdown: r.breakdown,
      ruleLimitPiastres: r.ruleLimitPiastres, hardStops: r.hardStops, flags: r.flags, recommendation: r.recommendation,
      createdBy: staff.subject, createdAt: new Date().toISOString(),
    };
    await this.d.store.transaction(async () => {
      for (const old of reviews.filter((x) => x.status === 'draft')) { old.status = 'superseded'; await this.d.store.creditReviews.put(old); }
      await this.d.store.creditReviews.put(review);
      await this.d.store.audit.append({ actor: staff.subject, action: 'credit_review.started', entity: 'sme', entityId: sme.id,
        details: { reviewId: review.id, kind: k, sellerScore: r.sellerScore, grade: r.sellerGrade, ruleLimit: r.ruleLimitPiastres, hardStops: r.hardStops } });
    });
    return review;
  }

  /** The officer's proposal goes to the head of credit (maker-checker). */
  async propose(reviewId: string, staff: Principal, input: { decision: 'approve' | 'decline'; limitPiastres?: number; note: string }): Promise<{ review: CreditReview; approval: Approval }> {
    const review = await this.get(reviewId);
    if (review.status !== 'draft') throw conflict(`This review is ${review.status}`);
    if (input.decision === 'approve') {
      if (review.hardStops.length) throw unprocessable(`This company cannot be approved: ${review.hardStops.join('; ')}`);
      const limit = input.limitPiastres;
      if (!limit || limit <= 0) throw unprocessable('Give the limit to approve');
      if (limit > review.ruleLimitPiastres) throw unprocessable(`The limit can be at most EGP ${(review.ruleLimitPiastres / 100).toLocaleString('en')} (25% of 12-month turnover)`);
      if (limit % (1_000 * 100) !== 0) throw unprocessable('Limits are set in whole thousands of pounds');
    }
    review.decision = input.decision;
    review.proposedLimitPiastres = input.decision === 'approve' ? input.limitPiastres : undefined;
    review.officerNote = input.note;
    const approval = await this.d.approvals.propose('credit.approve', 'credit_review', review.id,
      { smeId: review.smeId, decision: review.decision, limitPiastres: review.proposedLimitPiastres, sellerScore: review.sellerScore, grade: review.sellerGrade }, staff);
    review.status = 'proposed';
    review.approvalId = approval.id;
    await this.d.store.creditReviews.put(review);
    return { review, approval };
  }

  /** Runs when the head of credit approves the proposal (inside the approval's transaction). */
  private async apply(a: Approval, checker: Principal) {
    const review = await this.get(a.entityId);
    const sme = await this.d.store.smes.get(review.smeId);
    if (!sme) throw notFound('SME');
    const today = this.d.today();
    review.status = 'approved';
    review.decidedAt = new Date().toISOString();
    await this.d.store.creditReviews.put(review);

    if (review.decision === 'approve') {
      sme.facility = {
        status: 'active', limitPiastres: review.proposedLimitPiastres, sellerScore: review.sellerScore, sellerGrade: review.sellerGrade,
        approvedAt: review.decidedAt, reviewDueOn: addDays(today, this.d.credit.review.validityDays), reviewId: review.id,
      };
      if (review.kind === 'initial') { sme.status = 'active'; sme.kycStatus = 'verified'; sme.decisionNote = undefined; }
      for (const o of await this.d.store.owners.bySme(sme.id)) {
        if (o.reviewStatus === 'pending') { o.reviewStatus = 'verified'; await this.d.store.owners.put(o); }
      }
    } else if (review.kind === 'initial') {
      sme.status = 'declined';
      sme.decisionNote = review.officerNote;
    } else {
      // A declined annual review stops new financing; what is outstanding runs off normally.
      sme.facility = { ...(sme.facility ?? { status: 'none' }), status: 'suspended' };
    }
    await this.d.store.smes.put(sme);
    await this.d.store.audit.append({ actor: checker.subject, action: `credit_review.${review.decision === 'approve' ? 'approved' : 'declined'}`, entity: 'sme', entityId: sme.id,
      details: { reviewId: review.id, kind: review.kind, limit: review.proposedLimitPiastres, grade: review.sellerGrade, maker: a.makerId } });

    const limit = review.proposedLimitPiastres ? `EGP ${(review.proposedLimitPiastres / 100).toLocaleString('en')}` : '';
    if (review.decision === 'approve') {
      const open = this.d.financingEnabled?.() ?? true;
      await this.d.notify(sme.id,
        review.kind === 'initial' ? `Tadfuq: ${sme.legalName} is approved with a financing limit of ${limit}. ${open ? 'You can now finance your invoices.' : 'Invoice financing opens once our licence is granted; we will tell you.'}`
          : `Tadfuq: the annual review of ${sme.legalName} is done. Your financing limit is ${limit} until ${sme.facility!.reviewDueOn}.`,
        review.kind === 'initial' ? `تدفق: تمت الموافقة على ${sme.legalName} بحد تمويل ${limit}. ${open ? 'يمكنك الآن تمويل فواتيرك.' : 'يُتاح تمويل الفواتير بعد صدور الترخيص وسنبلغك.'}`
          : `تدفق: تمت المراجعة السنوية لـ ${sme.legalName}. حد التمويل ${limit} حتى ${sme.facility!.reviewDueOn}.`);
    } else {
      await this.d.notify(sme.id,
        review.kind === 'initial' ? `Tadfuq: we could not approve ${sme.legalName} at this time. Log in to see the reason or contact us.`
          : `Tadfuq: new financing for ${sme.legalName} is paused after the annual review. Existing advances are not affected. Contact us for details.`,
        review.kind === 'initial' ? `تدفق: لم نتمكن من الموافقة على ${sme.legalName} حاليًا. ادخل لمعرفة السبب أو تواصل معنا.`
          : `تدفق: تم إيقاف التمويل الجديد لـ ${sme.legalName} بعد المراجعة السنوية. التمويلات القائمة لا تتأثر.`);
    }
  }

  /** The head of credit sent the proposal back: the officer can start a new review. */
  private async returned(a: Approval, checker: Principal) {
    const review = await this.get(a.entityId);
    review.status = 'rejected';
    review.decidedAt = new Date().toISOString();
    await this.d.store.creditReviews.put(review);
    await this.d.store.audit.append({ actor: checker.subject, action: 'credit_review.returned', entity: 'sme', entityId: review.smeId, details: { reviewId: review.id } });
  }

  async get(id: string): Promise<CreditReview> {
    const r = await this.d.store.creditReviews.get(id);
    if (!r) throw notFound('Credit review');
    return r;
  }

  /** Daily: tell owners when the annual review is coming, and pause facilities past their review date. */
  async checkReviewsDue(): Promise<{ noticed: number; expired: number }> {
    const today = this.d.today();
    let noticed = 0; let expired = 0;
    for (const sme of await this.d.store.smes.byStatus('active')) {
      const f = sme.facility;
      if (!f || f.status !== 'active' || !f.reviewDueOn) continue;
      if (f.reviewDueOn < today) {
        sme.facility = { ...f, status: 'expired' };
        await this.d.store.smes.put(sme);
        await this.d.store.audit.append({ actor: 'system:jobs', action: 'facility.expired', entity: 'sme', entityId: sme.id, details: { reviewDueOn: f.reviewDueOn } });
        await this.d.notify(sme.id, `Tadfuq: the annual review of ${sme.legalName} is overdue, so new financing is paused. Upload a recent commercial register extract and 6 months of bank statements.`,
          `تدفق: المراجعة السنوية لـ ${sme.legalName} متأخرة، لذا تم إيقاف التمويل الجديد. ارفع مستخرج سجل تجاري حديث وكشوف حساب 6 أشهر.`);
        expired++;
      } else if (daysBetween(today, f.reviewDueOn) <= this.d.credit.review.noticeDays) {
        // One notice per facility review date.
        if (!(await this.d.kv.setIfAbsent(`review-notice:${sme.id}:${f.reviewDueOn}`, '1', (this.d.credit.review.noticeDays + 30) * 86_400))) continue;
        await this.d.store.audit.append({ actor: 'system:jobs', action: 'facility.review_notice', entity: 'sme', entityId: sme.id, details: { reviewDueOn: f.reviewDueOn } });
        await this.d.notify(sme.id, `Tadfuq: the annual review of ${sme.legalName} is due on ${f.reviewDueOn}. Please upload a recent commercial register extract and 6 months of bank statements.`,
          `تدفق: موعد المراجعة السنوية لـ ${sme.legalName} هو ${f.reviewDueOn}. يرجى رفع مستخرج سجل تجاري حديث وكشوف حساب 6 أشهر.`);
        noticed++;
      }
    }
    return { noticed, expired };
  }

  /** Reuses a recent company report; otherwise pulls a new one and keeps it as evidence. */
  private async bureauFor(sme: Sme, actor: string) {
    const last = await this.d.store.bureauReports.latest('sme', sme.id);
    if (last && Date.now() - Date.parse(last.pulledAt) < this.d.credit.review.bureauMaxAgeDays * 86_400_000) {
      return { provider: last.provider, providerRef: last.providerRef, found: last.score !== undefined || last.band !== undefined, score: last.score, band: last.band, summary: last.summary };
    }
    let r;
    try { r = await this.d.bureau.companyReport({ taxNo: sme.taxRegistrationNo, legalName: sme.legalName, commercialRegistryNo: sme.commercialRegistryNo }); }
    catch { throw new AppError(503, 'bureau_unavailable', 'I-Score is not responding. Try the review again shortly'); }
    await this.d.store.bureauReports.put({
      id: this.d.store.newId(), subjectType: 'sme', subjectId: sme.id, taxNo: sme.taxRegistrationNo, provider: r.provider,
      providerRef: r.providerRef, score: r.score, band: r.band, summary: r.summary, pulledBy: actor, pulledAt: new Date().toISOString(),
    });
    if (r.score !== undefined) { sme.iscoreScore = r.score; await this.d.store.smes.put(sme); }
    return r;
  }
}

export const reviewView = (r: CreditReview) => ({
  ...r,
  ruleLimit: r.ruleLimitPiastres / 100,
  proposedLimit: r.proposedLimitPiastres === undefined ? undefined : r.proposedLimitPiastres / 100,
});
