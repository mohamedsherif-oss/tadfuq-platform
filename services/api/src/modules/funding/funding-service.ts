import type { EmailSender } from '../../adapters/email.js';
import type { SmsSender } from '../../adapters/sms.js';
import type { Principal } from '../../auth/authenticate.js';
import type { CreditPolicy, Grade } from '../../config/index.js';
import type { Approval, BankUser, CollectionRoute, Counterparty, FactoringRequest, FundingLine, Invoice, LineCheck, PartnerBank } from '../../domain/types.js';
import { daysBetween } from '../../lib/dates.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import type { Store } from '../../repositories/store.js';
import type { ApprovalService } from '../approvals/approval-service.js';
import { pastDue } from '../factoring/advance-account.js';
import type { OperationsService } from '../factoring/operations-service.js';

export interface FundingDeps {
  store: Store;
  approvals: ApprovalService;
  ops: OperationsService;
  sms: SmsSender;
  email: EmailSender;
  policy: CreditPolicy;
  today: () => string;
}

/** One funded invoice slice of an advance, as the funding view sees it. */
export interface PortfolioRow {
  requestId: string;
  reference: string;
  lineId?: string;
  smeId: string;
  invoiceId: string;
  etaUuid: string;
  buyerId: string;
  buyerTaxNo: string;
  buyerGroup: string;
  sector: string;
  grade: Grade;
  route: CollectionRoute;
  faceOutstandingPiastres: number;   // invoice value still financed (pro rata to the advance outstanding)
  principalOutstandingPiastres: number;
  /** The part of that outstanding drawn from the bank line. */
  lineDrawnPiastres: number;
  daysPastDue: number;
  dueDate: string;
  tenorDays: number;                 // from today
  status: FactoringRequest['status'];
}

const OUTSTANDING: FactoringRequest['status'][] = ['disbursed', 'defaulted'];
const COMMITTED: FactoringRequest['status'][] = ['accepted', 'in_batch', 'disbursed', 'defaulted'];

/**
 * Funding lines from partner banks: which line funds each advance, the
 * borrowing base (eligible receivables × the bank's advance rate), covenant
 * tests (PAR30, largest buyer, leverage), Tadfuq's own concentration limits
 * (buyer group, sector, largest buyer) and the Partner Bank Portal views.
 */
export class FundingService {
  constructor(private readonly d: FundingDeps) {
    d.approvals.register('funding_line.change', (a, c) => this.applyLineChange(a, c));
  }

  // --- Portfolio ------------------------------------------------------------------------------------------
  async portfolio(statuses = OUTSTANDING): Promise<PortfolioRow[]> {
    const today = this.d.today();
    const rows: PortfolioRow[] = [];
    for (const req of (await this.d.store.factoring.byStatus(statuses)).filter((r) => r.kind === 'factoring')) {
      const pos = await this.d.ops.positionOf(req);
      const outstanding = OUTSTANDING.includes(req.status) ? pos.principalOutstandingPiastres : req.advancePiastres;
      if (outstanding <= 0) continue;
      const dpd = OUTSTANDING.includes(req.status) ? pastDue(req, pos.ledger, pos, today, this.d.policy.operations.dilutionRepayBusinessDays).days : 0;
      const parts = await this.parts(req);
      const totalAdvance = parts.reduce((a, p) => a + p.advance, 0) || 1;
      for (const p of parts) {
        const share = p.advance / totalAdvance;
        rows.push({
          requestId: req.id, reference: req.reference, lineId: req.fundingLineId, smeId: req.smeId, invoiceId: p.invoice.id, etaUuid: p.invoice.etaUuid,
          buyerId: p.buyer.id, buyerTaxNo: p.buyer.taxRegistrationNo, buyerGroup: p.buyer.groupName ?? p.buyer.taxRegistrationNo,
          sector: p.buyer.sector ?? 'unknown', grade: p.grade, route: req.collectionRoute,
          faceOutstandingPiastres: Math.round(p.net * (outstanding / req.advancePiastres)),
          principalOutstandingPiastres: Math.round(outstanding * share),
          lineDrawnPiastres: req.fundingLineId ? Math.round((outstanding * share * (req.fundingShareBps ?? 10_000)) / 10_000) : 0,
          daysPastDue: dpd, dueDate: req.dueDate ?? p.invoice.dueDate, tenorDays: Math.max(0, daysBetween(today, req.dueDate ?? p.invoice.dueDate)), status: req.status,
        });
      }
    }
    return rows;
  }

  private async parts(req: FactoringRequest) {
    const out: { invoice: Invoice; buyer: Counterparty; grade: Grade; advance: number; net: number }[] = [];
    for (const [i, invoiceId] of req.invoiceIds.entries()) {
      const invoice = (await this.d.store.invoices.get(invoiceId))!;
      const buyer = (await this.d.store.counterparties.get(invoice.counterpartyId))!;
      const a = req.assessmentIds[i] ? await this.d.store.assessments.get(req.assessmentIds[i]) : undefined;
      out.push({ invoice, buyer, grade: (a?.grade ?? 'C') as Grade, advance: a?.advancePiastres ?? req.advancePiastres, net: a?.netAmountPiastres ?? invoice.totalPiastres });
    }
    return out;
  }

  // --- Line position: drawn, borrowing base, covenants ------------------------------------------------------
  eligible(line: FundingLine, r: Pick<PortfolioRow, 'grade' | 'sector' | 'route' | 'daysPastDue' | 'tenorDays'>) {
    const e = line.eligibility;
    return e.grades.includes(r.grade) && !e.excludedSectors.includes(r.sector) && e.routes.includes(r.route)
      && r.daysPastDue <= e.maxDaysPastDue && r.tenorDays <= e.maxTenorDays;
  }

  async lineMetrics(line: FundingLine, rows?: PortfolioRow[]) {
    const all = rows ?? await this.portfolio();
    const mine = all.filter((r) => r.lineId === line.id);
    const drawn = sum(mine.map((r) => r.lineDrawnPiastres));
    const eligibleFace = sum(mine.filter((r) => this.eligible(line, r)).map((r) => r.faceOutstandingPiastres));
    const borrowingBase = Math.floor((eligibleFace * line.advanceRateBps) / 10_000);
    const par30 = sum(mine.filter((r) => r.daysPastDue >= 30).map((r) => r.lineDrawnPiastres));
    const byBuyer = groupSum(mine, (r) => r.buyerGroup, (r) => r.lineDrawnPiastres);
    const largest = Math.max(0, ...byBuyer.values());
    const totalDrawn = sum(all.map((r) => r.lineDrawnPiastres));
    return {
      limitPiastres: line.limitPiastres,
      drawnPiastres: drawn,
      eligibleReceivablesPiastres: eligibleFace,
      borrowingBasePiastres: borrowingBase,
      availablePiastres: Math.max(0, Math.min(line.limitPiastres, borrowingBase) - drawn),
      undrawnLimitPiastres: Math.max(0, line.limitPiastres - drawn),
      par30Bps: drawn ? Math.round((par30 / drawn) * 10_000) : 0,
      largestBuyerShareBps: drawn ? Math.round((largest / drawn) * 10_000) : 0,
      leverageX100: Math.round((totalDrawn / this.d.policy.funding.equityPiastres) * 100),
      advances: new Set(mine.map((r) => r.requestId)).size,
    };
  }

  breaches(line: FundingLine, m: Awaited<ReturnType<FundingService['lineMetrics']>>): string[] {
    const c = line.covenants;
    const out: string[] = [];
    if (m.drawnPiastres > Math.min(line.limitPiastres, m.borrowingBasePiastres)) out.push(`Drawn EGP ${egp(m.drawnPiastres)} is above the borrowing base EGP ${egp(Math.min(line.limitPiastres, m.borrowingBasePiastres))}`);
    if (m.par30Bps > c.maxPar30Bps) out.push(`PAR30 ${pct(m.par30Bps)} is above ${pct(c.maxPar30Bps)}`);
    if (m.drawnPiastres >= c.shareTestsFromPiastres && m.largestBuyerShareBps > c.maxSingleBuyerShareBps) out.push(`Largest buyer is ${pct(m.largestBuyerShareBps)} of the line, above ${pct(c.maxSingleBuyerShareBps)}`);
    if (m.leverageX100 > c.maxLeverage * 100) out.push(`Leverage ${m.leverageX100 / 100}x is above ${c.maxLeverage}x`);
    return out;
  }

  /** Daily test of every open line. A breach stops new draws on that line and tells the bank. */
  async checkLines(): Promise<{ checked: number; breached: number }> {
    const rows = await this.portfolio();
    const today = this.d.today();
    let checked = 0; let breached = 0;
    for (const line of (await this.d.store.fundingLines.all()).filter((l) => l.status !== 'closed')) {
      const m = await this.lineMetrics(line, rows);
      const br = this.breaches(line, m);
      const check: LineCheck = { id: this.d.store.newId(), lineId: line.id, checkedOn: today, metrics: m, breaches: br, createdAt: new Date().toISOString() };
      await this.d.store.lineChecks.put(check);
      checked++;
      if (br.length && line.status === 'active') {
        line.status = 'covenant_breach';
        await this.d.store.fundingLines.put(line);
        await this.d.store.audit.append({ actor: 'system:jobs', action: 'funding_line.breach', entity: 'funding_line', entityId: line.id, details: { breaches: br } });
        await this.tellBank(line.bankId, `Tadfuq: covenant test on ${line.name} on ${today}: ${br.join('; ')}. No new drawings until resolved.`);
        breached++;
      } else if (!br.length && line.status === 'covenant_breach') {
        line.status = 'active';
        await this.d.store.fundingLines.put(line);
        await this.d.store.audit.append({ actor: 'system:jobs', action: 'funding_line.cured', entity: 'funding_line', entityId: line.id, details: {} });
        await this.tellBank(line.bankId, `Tadfuq: ${line.name} meets all covenants again on ${today}.`);
      } else if (br.length) breached++;
    }
    return { checked, breached };
  }

  /**
   * Picks the line for an advance at payout: active, in term, eligible, with
   * headroom under its limit and borrowing base, and within the leverage cap.
   * The line funds what its borrowing base allows (the bank's advance rate on
   * the invoices); Tadfuq's own money funds the rest. `pending` holds what this
   * batch already drew from each line.
   */
  async chooseLine(req: FactoringRequest, pending: Map<string, number>): Promise<{ lineId?: string; shareBps?: number; reason?: string }> {
    const today = this.d.today();
    const rows = await this.portfolio();
    const mine = (await this.portfolioRowsFor(req));
    const totalDrawn = sum(rows.map((r) => r.lineDrawnPiastres)) + sum([...pending.values()]);
    const reasons: string[] = [];
    for (const line of (await this.d.store.fundingLines.all()).sort((a, b) => a.priority - b.priority)) {
      if (line.status !== 'active') { reasons.push(`${line.name}: ${line.status.replace(/_/g, ' ')}`); continue; }
      if (line.startsOn > today || line.maturesOn < req.dueDate!) { reasons.push(`${line.name}: outside the line's term`); continue; }
      if (!mine.every((r) => this.eligible(line, r))) { reasons.push(`${line.name}: not eligible (grade, sector, route or tenor)`); continue; }
      const m = await this.lineMetrics(line, rows);
      const used = m.drawnPiastres + (pending.get(line.id) ?? 0);
      const base = Math.floor(((m.eligibleReceivablesPiastres + sum(mine.map((r) => r.faceOutstandingPiastres))) * line.advanceRateBps) / 10_000);
      const draw = Math.min(req.advancePiastres, Math.min(line.limitPiastres, base) - used);
      // The bank must fund most of the advance; a sliver of headroom is not worth a drawing.
      if (draw < req.advancePiastres * 0.5) { reasons.push(`${line.name}: no headroom`); continue; }
      if (totalDrawn + draw > this.d.policy.funding.equityPiastres * Math.min(this.d.policy.funding.maxLeverage, line.covenants.maxLeverage)) {
        return { reason: 'Leverage cap reached: Tadfuq cannot borrow more against its equity' };
      }
      pending.set(line.id, (pending.get(line.id) ?? 0) + draw);
      return { lineId: line.id, shareBps: Math.floor((draw * 10_000) / req.advancePiastres) };
    }
    return { reason: reasons.length ? reasons.join('; ') : 'No funding line is set up' };
  }

  private async portfolioRowsFor(req: FactoringRequest): Promise<PortfolioRow[]> {
    const today = this.d.today();
    const parts = await this.parts(req);
    return parts.map((p) => ({
      requestId: req.id, reference: req.reference, smeId: req.smeId, invoiceId: p.invoice.id, etaUuid: p.invoice.etaUuid, buyerId: p.buyer.id,
      buyerTaxNo: p.buyer.taxRegistrationNo, buyerGroup: p.buyer.groupName ?? p.buyer.taxRegistrationNo, sector: p.buyer.sector ?? 'unknown', grade: p.grade,
      route: req.collectionRoute, faceOutstandingPiastres: p.net, principalOutstandingPiastres: p.advance, lineDrawnPiastres: 0, daysPastDue: 0,
      dueDate: req.dueDate ?? p.invoice.dueDate, tenorDays: Math.max(0, daysBetween(today, req.dueDate ?? p.invoice.dueDate)), status: req.status,
    }));
  }

  // --- Tadfuq's own concentration limits, checked at offer time -------------------------------------------
  /** Reasons an extra advance on this buyer would break a concentration limit or exceed available funding. */
  async concentrationReasons(buyer: Counterparty, advancePiastres: number, pendingInOffer: number): Promise<string[]> {
    const c = this.d.policy.concentration;
    const rows = await this.portfolio(COMMITTED);
    const total = sum(rows.map((r) => r.principalOutstandingPiastres)) + pendingInOffer + advancePiastres;
    const group = buyer.groupName ?? buyer.taxRegistrationNo;
    const sector = buyer.sector ?? 'unknown';
    const groupNow = sum(rows.filter((r) => r.buyerGroup === group).map((r) => r.principalOutstandingPiastres)) + advancePiastres;
    const out: string[] = [];
    if (groupNow > c.maxBuyerGroupPiastres) out.push(`Would take Tadfuq's exposure to the ${buyer.groupName ? `${buyer.groupName} group` : 'buyer'} above EGP ${egp(c.maxBuyerGroupPiastres)}`);
    if (total >= c.shareLimitsFromPiastres) {
      const sectorNow = sum(rows.filter((r) => r.sector === sector).map((r) => r.principalOutstandingPiastres)) + advancePiastres;
      if (sector !== 'unknown' && sectorNow / total > c.maxSectorShareBps / 10_000) out.push(`Would take the ${sector} sector above ${pct(c.maxSectorShareBps)} of the portfolio`);
      if (groupNow / total > c.maxSingleBuyerShareBps / 10_000) out.push(`Would take this buyer above ${pct(c.maxSingleBuyerShareBps)} of the portfolio`);
    }
    // Is there funding to pay it out? Lines that can draw, less what is drawn and already promised.
    const lines = (await this.d.store.fundingLines.all()).filter((l) => l.status === 'active' && l.maturesOn >= this.d.today());
    const outstanding = await this.portfolio();
    let room = 0;
    for (const l of lines) room += (await this.lineMetrics(l, outstanding)).undrawnLimitPiastres;
    const promised = sum(rows.filter((r) => r.status === 'accepted' || r.status === 'in_batch').map((r) => r.principalOutstandingPiastres));
    if (room - promised - pendingInOffer < advancePiastres) out.push('Tadfuq has no funding available for this right now. Please try again later');
    return out;
  }

  async portfolioReport() {
    const rows = await this.portfolio();
    const total = sum(rows.map((r) => r.principalOutstandingPiastres));
    const top = (key: (r: PortfolioRow) => string, n = 10) => [...groupSum(rows, key).entries()].sort((a, b) => b[1] - a[1]).slice(0, n)
      .map(([k, v]) => ({ key: k, outstandingPiastres: v, shareBps: total ? Math.round((v / total) * 10_000) : 0 }));
    const drawnByLines = sum(rows.map((r) => r.lineDrawnPiastres));
    return {
      outstandingPiastres: total,
      leverageX100: Math.round((drawnByLines / this.d.policy.funding.equityPiastres) * 100),
      maxLeverage: this.d.policy.funding.maxLeverage,
      par30Bps: total ? Math.round((sum(rows.filter((r) => r.daysPastDue >= 30).map((r) => r.principalOutstandingPiastres)) / total) * 10_000) : 0,
      byBuyerGroup: top((r) => r.buyerGroup),
      bySector: top((r) => r.sector),
      bySme: top((r) => r.smeId),
      byGrade: top((r) => r.grade),
      limits: this.d.policy.concentration,
    };
  }

  // --- Banks, lines (maker-checker), bank users ---------------------------------------------------------------
  async createBank(staff: Principal, input: { name: string; code: string }) {
    if ((await this.d.store.banks.all()).some((b) => b.code === input.code)) throw conflict('A bank with this code exists');
    const b: PartnerBank = { id: this.d.store.newId(), name: input.name, code: input.code, createdBy: staff.subject, createdAt: new Date().toISOString() };
    await this.d.store.banks.put(b);
    await this.d.store.audit.append({ actor: staff.subject, action: 'bank.created', entity: 'partner_bank', entityId: b.id, details: input });
    return b;
  }

  /** New line or a change to one: proposed by one person, applied when another approves. */
  async proposeLine(staff: Principal, spec: Omit<FundingLine, 'id' | 'createdAt' | 'status' | 'holdReason'> & { lineId?: string; status?: FundingLine['status'] }) {
    if (!(await this.d.store.banks.get(spec.bankId))) throw notFound('Bank');
    if (spec.maturesOn <= spec.startsOn) throw unprocessable('The line must mature after it starts');
    if (spec.advanceRateBps <= 0 || spec.advanceRateBps > 10_000) throw unprocessable('Advance rate must be between 0 and 100%');
    if (spec.lineId && !(await this.d.store.fundingLines.get(spec.lineId))) throw notFound('Line');
    return this.d.approvals.propose('funding_line.change', 'funding_line', spec.lineId ?? `new:${spec.bankId}:${spec.name}`, spec as unknown as Record<string, unknown>, staff);
  }

  private async applyLineChange(a: Approval, checker: Principal) {
    const p = a.payload as unknown as FundingLine & { lineId?: string };
    const existing = p.lineId ? await this.d.store.fundingLines.get(p.lineId) : undefined;
    const line: FundingLine = {
      id: existing?.id ?? this.d.store.newId(), bankId: p.bankId, name: p.name, limitPiastres: p.limitPiastres, costBps: p.costBps,
      advanceRateBps: p.advanceRateBps, eligibility: p.eligibility, covenants: p.covenants, startsOn: p.startsOn, maturesOn: p.maturesOn,
      status: p.status ?? existing?.status ?? 'active', holdReason: existing?.holdReason, priority: p.priority ?? 100, createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    await this.d.store.fundingLines.put(line);
    await this.d.store.audit.append({ actor: checker.subject, action: existing ? 'funding_line.changed' : 'funding_line.created', entity: 'funding_line', entityId: line.id,
      details: { maker: a.makerId, limit: line.limitPiastres, advanceRateBps: line.advanceRateBps, costBps: line.costBps } });
  }

  /** The bank can stop new drawings on its line, and lift the hold. */
  async setHold(p: Principal, bankId: string, lineId: string, hold: boolean, reason?: string) {
    const line = await this.d.store.fundingLines.get(lineId);
    if (!line || line.bankId !== bankId) throw notFound('Line');
    if (hold) {
      if (!reason) throw unprocessable('Give a reason for the hold');
      line.status = 'held_by_bank'; line.holdReason = reason;
    } else {
      if (line.status !== 'held_by_bank') throw conflict('The line is not on hold');
      line.status = 'active'; line.holdReason = undefined;
    }
    await this.d.store.fundingLines.put(line);
    await this.d.store.audit.append({ actor: p.subject, action: hold ? 'funding_line.held' : 'funding_line.released', entity: 'funding_line', entityId: line.id, details: { reason } });
    return line;
  }

  async inviteBankUser(staff: Principal, bankId: string, input: { fullName: string; phone: string; email?: string; role: BankUser['role'] }) {
    const bank = await this.d.store.banks.get(bankId);
    if (!bank) throw notFound('Bank');
    if ((await this.d.store.bankUsers.byBank(bankId)).some((u) => u.phone === input.phone && u.status !== 'removed')) throw conflict('Already a user');
    const now = new Date().toISOString();
    const u: BankUser = { id: this.d.store.newId(), bankId, phone: input.phone, fullName: input.fullName, email: input.email, role: input.role, status: 'invited', invitedBy: staff.subject, createdAt: now, updatedAt: now };
    await this.d.store.bankUsers.put(u);
    await this.d.store.audit.append({ actor: staff.subject, action: 'bank_user.invited', entity: 'partner_bank', entityId: bankId, details: { userId: u.id, role: u.role } });
    await this.d.sms.send({ to: u.phone, purpose: 'notice', text: `Tadfuq: you are invited to the Partner Bank Portal for ${bank.name}. Sign up or sign in with this mobile number.` });
    return { id: u.id, fullName: u.fullName, role: u.role, status: u.status };
  }

  async claimInvitations(subject: string, phone?: string): Promise<string[]> {
    if (!phone) return [];
    const out: string[] = [];
    for (const u of await this.d.store.bankUsers.invitedByPhone(phone)) {
      u.subject = subject; u.status = 'active'; u.updatedAt = new Date().toISOString();
      await this.d.store.bankUsers.put(u);
      await this.d.store.audit.append({ actor: subject, action: 'bank_user.joined', entity: 'partner_bank', entityId: u.bankId, details: { role: u.role } });
      out.push(u.bankId);
    }
    return out;
  }

  /** The bank's invoice-level loan tape for one line, as CSV. */
  async tapeCsv(bankId: string, lineId: string): Promise<string> {
    const line = await this.d.store.fundingLines.get(lineId);
    if (!line || line.bankId !== bankId) throw notFound('Line');
    const rows = (await this.portfolio(['disbursed', 'defaulted', 'settled', 'written_off'])).filter((r) => r.lineId === lineId);
    const head = ['reference', 'eta_uuid', 'seller_id', 'buyer_tax_no', 'buyer_group', 'sector', 'grade', 'route', 'status', 'due_date', 'days_past_due',
      'face_outstanding_egp', 'principal_outstanding_egp', 'line_drawn_egp', 'eligible'];
    const lines = rows.map((r) => [r.reference, r.etaUuid, r.smeId, r.buyerTaxNo, r.buyerGroup, r.sector, r.grade, r.route, r.status, r.dueDate, r.daysPastDue,
      egpPlain(r.faceOutstandingPiastres), egpPlain(r.principalOutstandingPiastres), egpPlain(r.lineDrawnPiastres), this.eligible(line, r) ? 'yes' : 'no'].map(csv).join(','));
    return [head.join(','), ...lines].join('\n') + '\n';
  }

  private async tellBank(bankId: string, text: string) {
    for (const u of (await this.d.store.bankUsers.byBank(bankId)).filter((x) => x.status === 'active')) {
      await this.d.sms.send({ to: u.phone, text, purpose: 'notice' }).catch(() => undefined);
      if (u.email) await this.d.email.send({ to: u.email, subject: 'Tadfuq funding line notice', text, purpose: 'notice' }).catch(() => undefined);
    }
  }
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
function groupSum(rows: PortfolioRow[], key: (r: PortfolioRow) => string, value: (r: PortfolioRow) => number = (r) => r.principalOutstandingPiastres) {
  const m = new Map<string, number>();
  for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + value(r));
  return m;
}
const egp = (p: number) => (p / 100).toLocaleString('en');
const egpPlain = (p: number) => `${Math.trunc(p / 100)}.${String(Math.abs(p) % 100).padStart(2, '0')}`;
const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 1 : 0)}%`;
const csv = (v: unknown) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
