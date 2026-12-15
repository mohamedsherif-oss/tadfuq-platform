import { createHash } from 'node:crypto';
import type { Principal } from '../../auth/authenticate.js';
import type { Approval, RegulatoryReport } from '../../domain/types.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { toEgp } from '../../lib/money.js';
import type { Store } from '../../repositories/store.js';
import type { ApprovalService } from '../approvals/approval-service.js';
import type { PortfolioRow } from '../funding/funding-service.js';
import type { AmlService } from './aml-service.js';
import type { ComplaintsService } from './complaints-service.js';

export interface ReportsDeps {
  store: Store;
  approvals: ApprovalService;
  aml: AmlService;
  complaints: ComplaintsService;
  portfolio: () => Promise<PortfolioRow[]>;
}

const now = () => new Date().toISOString();

/** "2026-11" → Nov 1–30; "2026-Q4" → Oct 1–Dec 31; "2026-12-31" → that day. */
export function periodRange(period: string): { from: string; to: string } {
  let m = /^(\d{4})-(\d{2})$/.exec(period);
  if (m) {
    const last = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
    return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, '0')}` };
  }
  m = /^(\d{4})-Q([1-4])$/.exec(period);
  if (m) {
    const q = Number(m[2]);
    const end = new Date(Date.UTC(Number(m[1]), q * 3, 0)).toISOString().slice(0, 10);
    return { from: `${m[1]}-${String(q * 3 - 2).padStart(2, '0')}-01`, to: end };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(period)) return { from: period, to: period };
  throw unprocessable('Period must be YYYY-MM, YYYY-Qn or YYYY-MM-DD');
}

const PERIOD_KIND: Record<RegulatoryReport['type'], RegExp> = {
  fra_portfolio: /^\d{4}-\d{2}$/, fra_complaints: /^\d{4}-Q[1-4]$/, aml_summary: /^\d{4}-Q[1-4]$/, outsourcing_register: /^\d{4}-\d{2}-\d{2}$/,
};

/**
 * Regulatory reports: generated from the platform's own records, checked and
 * approved by a second person (maker-checker), then frozen: the approved figures
 * and their hash are what is submitted to the FRA.
 */
export class ReportsService {
  constructor(private readonly d: ReportsDeps) {
    d.approvals.register('report.approve', (a, checker) => this.approved(a, checker), (a) => this.rejected(a));
  }

  async generate(actor: string, type: RegulatoryReport['type'], period: string) {
    if (!PERIOD_KIND[type].test(period)) throw unprocessable(`Period for ${type} must look like ${type === 'fra_portfolio' ? '2026-11' : type === 'outsourcing_register' ? '2026-12-31' : '2026-Q4'}`);
    const existing = (await this.d.store.reports.all()).find((r) => r.type === type && r.period === period && r.status !== 'draft');
    if (existing) throw conflict(`This report is already ${existing.status}`);
    const data = await this.build(type, period);
    const old = (await this.d.store.reports.all()).find((r) => r.type === type && r.period === period);
    const id = old?.id ?? this.d.store.newId();
    const r: RegulatoryReport = {
      id, ref: `RPT-${type.toUpperCase()}-${period}`, status: 'draft', type, period, data, hash: hashOf(data), generatedBy: actor,
      createdAt: old?.createdAt ?? now(), updatedAt: now(),
    };
    await this.d.store.reports.put(r);
    await this.d.store.audit.append({ actor, action: 'report.generated', entity: 'regulatory_report', entityId: id, details: { type, period, hash: r.hash } });
    return r;
  }

  private async build(type: RegulatoryReport['type'], period: string): Promise<Record<string, unknown>> {
    const { from, to } = periodRange(period);
    if (type === 'fra_complaints') return { from, to, ...(await this.d.complaints.stats(from, to)) };
    if (type === 'aml_summary') return { from, to, ...(await this.d.aml.summary(from, to)) };
    if (type === 'outsourcing_register') {
      const vendors = (await this.d.store.vendors.all()).filter((v) => v.status === 'active');
      return { asOf: to, vendors: vendors.map((v) => ({ name: v.name, service: v.service, dataCategories: v.dataCategories, storesCustomerData: v.storesCustomerData,
        location: v.location, critical: v.critical, contractStart: v.contractStart, contractEnd: v.contractEnd, fraNotifiedOn: v.fraNotifiedOn, exitPlan: v.exitPlan })) };
    }
    // FRA portfolio: activity in the month and the book as at the run.
    let disbursed = 0; let disbursedCount = 0; let repaid = 0; let writtenOff = 0; let recovered = 0; let lateInterest = 0;
    const defaulted: string[] = [];
    for (const req of (await this.d.store.factoring.all()).filter((r) => r.kind === 'factoring')) {
      for (const e of await this.d.store.ledger.byRequest(req.id)) {
        if (e.valueDate < from || e.valueDate > to) continue;
        if (e.kind === 'advance') { disbursed += e.amountPiastres; disbursedCount++; }
        if (e.kind === 'repayment_principal') repaid += e.amountPiastres;
        if (e.kind === 'write_off') writtenOff += e.amountPiastres;
        if (e.kind === 'recovery') recovered += e.amountPiastres;
        if (e.kind === 'late_interest') lateInterest += e.amountPiastres;
      }
      if (req.defaultedAt && req.defaultedAt.slice(0, 10) >= from && req.defaultedAt.slice(0, 10) <= to) defaulted.push(req.reference);
    }
    const rows = await this.d.portfolio();
    const total = rows.reduce((a, r) => a + r.principalOutstandingPiastres, 0);
    const bucket = (d: number) => (d <= 0 ? 'current' : d <= 30 ? '1-30' : d <= 60 ? '31-60' : d <= 90 ? '61-90' : '90+');
    const group = (k: (r: PortfolioRow) => string) => rows.reduce<Record<string, number>>((m, r) => ({ ...m, [k(r)]: (m[k(r)] ?? 0) + toEgp(r.principalOutstandingPiastres) }), {});
    return {
      from, to,
      activity: { advancesPaidOut: disbursedCount, amountPaidOut: toEgp(disbursed), principalRepaid: toEgp(repaid), lateInterestCharged: toEgp(lateInterest),
        defaults: defaulted.length, writtenOff: toEgp(writtenOff), recovered: toEgp(recovered) },
      book: {
        outstanding: toEgp(total), advances: new Set(rows.map((r) => r.requestId)).size, smes: new Set(rows.map((r) => r.smeId)).size,
        buyers: new Set(rows.map((r) => r.buyerTaxNo)).size,
        byGrade: group((r) => r.grade), byRoute: group((r) => r.route), bySector: group((r) => r.sector), daysPastDue: group((r) => bucket(r.daysPastDue)),
      },
      note: 'Book figures are as at the date the report was generated.',
    };
  }

  async submitForApproval(staff: Principal, id: string) {
    const r = await this.get(id);
    if (r.status !== 'draft') throw conflict(`Report is ${r.status}`);
    const a = await this.d.approvals.propose('report.approve', 'regulatory_report', r.id, { ref: r.ref, hash: r.hash }, staff);
    r.status = 'pending_approval'; r.approvalId = a.id; r.updatedAt = now();
    await this.d.store.reports.put(r);
    return a;
  }

  private async approved(a: Approval, checker: Principal) {
    const r = await this.get(a.entityId);
    if (r.hash !== a.payload.hash || hashOf(r.data) !== r.hash) throw conflict('The report changed after it was sent for approval: generate it again');
    Object.assign(r, { status: 'approved', approvedBy: checker.subject, approvedAt: now(), updatedAt: now() });
    await this.d.store.reports.put(r);
  }

  private async rejected(a: Approval) {
    const r = await this.get(a.entityId);
    r.status = 'draft'; r.approvalId = undefined; r.updatedAt = now();
    await this.d.store.reports.put(r);
  }

  async markSubmitted(staff: Principal, id: string, submissionRef: string) {
    const r = await this.get(id);
    if (r.status !== 'approved') throw conflict('Only an approved report can be submitted');
    Object.assign(r, { status: 'submitted', submittedBy: staff.subject, submittedAt: now(), submissionRef, updatedAt: now() });
    await this.d.store.reports.put(r);
    await this.d.store.audit.append({ actor: staff.subject, action: 'report.submitted', entity: 'regulatory_report', entityId: r.id, details: { ref: r.ref, submissionRef, hash: r.hash } });
    return r;
  }

  async get(id: string) {
    const r = await this.d.store.reports.get(id);
    if (!r) throw notFound('Report');
    return r;
  }

  async list() { return (await this.d.store.reports.all()).reverse().map(({ data: _d, ...r }) => r); }

  /** Flat CSV of the report's figures: one "section.key,value" line per figure. */
  csv(r: RegulatoryReport) {
    const lines: string[] = ['field,value'];
    const walk = (prefix: string, v: unknown) => {
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) walk(prefix ? `${prefix}.${k}` : k, x);
      else lines.push(`${prefix},${JSON.stringify(Array.isArray(v) ? v : v ?? '')}`);
    };
    walk('', r.data);
    lines.push(`report.hash,"${r.hash}"`, `report.status,"${r.status}"`);
    return `${lines.join('\n')}\n`;
  }
}

/** Canonical JSON (keys sorted), so the hash survives storage that reorders keys (PostgreSQL jsonb). */
export const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
};
export const hashOf = (data: unknown) => createHash('sha256').update(canonical(data)).digest('hex');
