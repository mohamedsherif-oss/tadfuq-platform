import type { ScreeningProvider } from '../../adapters/payments.js';
import type { Principal } from '../../auth/authenticate.js';
import type { CompliancePolicy } from '../../config/index.js';
import type { AmlAlert, AmlCase, AmlProfile, Approval, BankTransaction, FactoringRequest } from '../../domain/types.js';
import { addDays, daysBetween } from '../../lib/dates.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { toEgp } from '../../lib/money.js';
import type { Store } from '../../repositories/store.js';
import type { ApprovalService } from '../approvals/approval-service.js';

export interface AmlDeps {
  store: Store;
  screening: ScreeningProvider;
  approvals: ApprovalService;
  policy: CompliancePolicy['aml'];
  today: () => string;
}

/** What a customer sees when compliance holds the account: nothing that could tip them off. */
export const UNDER_REVIEW = 'Your account is under review. Please contact Tadfuq support. / حسابك قيد المراجعة. يرجى التواصل مع دعم تدفق.';

const ref = (prefix: string, id: string) => `${prefix}-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
const now = () => new Date().toISOString();

/** Loose name match for payer checks: shared words after dropping company suffixes. */
export function nameSimilarity(a: string, b: string): number {
  const stop = new Set(['co', 'company', 'ltd', 'llc', 'sae', 's', 'a', 'e', 'for', 'and', 'the', 'trading', 'group', 'شركة', 'ش', 'م', 'م.']);
  const words = (x: string) => new Set(x.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1 && !stop.has(w)));
  const A = words(a); const B = words(b);
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common / Math.min(A.size, B.size);
}

/**
 * AML/CFT under Law 80 of 2002 and the EMLCU rules: customer risk rating with
 * enhanced due diligence for high risk, sanctions screening of companies and
 * owners, transaction monitoring on the collection account and payouts, alerts
 * worked into cases, and suspicious transaction reports decided by two people.
 * Customers never see any of it: a hold shows only a neutral "under review".
 */
export class AmlService {
  constructor(private readonly d: AmlDeps) {
    d.approvals.register('aml.high_risk_decision', (a, checker) => this.applyDecision(a, checker), (a) => this.strRejected(a));
  }

  // --- Risk rating -------------------------------------------------------------------------------------------
  async profile(smeId: string) { return this.d.store.amlProfiles.get(smeId); }

  async rate(smeId: string, actor: string): Promise<AmlProfile> {
    const sme = await this.d.store.smes.get(smeId);
    if (!sme) throw notFound('Company');
    const today = this.d.today();
    const owners = await this.d.store.owners.bySme(smeId);
    const old = await this.d.store.amlProfiles.get(smeId);
    const factors: AmlProfile['factors'] = [];
    const add = (factor: string, points: number) => factors.push({ factor, points });

    const screening: AmlProfile['screening'] = [{ entity: 'company', name: sme.legalName, result: await this.d.screening.screen(sme.legalName, sme.taxRegistrationNo) }];
    for (const o of owners) screening.push({ entity: `owner:${o.id}`, name: o.fullName, result: await this.d.screening.screen(o.fullName, o.idLast4) });

    if (sme.sector && this.d.policy.highRiskSectors.some((x) => sme.sector!.toLowerCase().includes(x))) add(`Higher-risk sector (${sme.sector})`, 25);
    if (owners.some((o) => o.pep)) add('A politically exposed person among the owners', 50);
    if (owners.some((o) => o.nationality !== 'EG')) add('Foreign owner', 15);
    if (owners.length >= 5 || (owners.length && Math.max(...owners.map((o) => o.shareBps)) < 2_500)) add('No clear controlling owner', 10);
    if (sme.etaOnboardedOn && daysBetween(sme.etaOnboardedOn, today) < 365) add('Less than a year of e-invoicing history', 10);
    const cases = await this.d.store.amlCases.bySme(smeId);
    if (cases.some((c) => c.status === 'str_filed')) add('Suspicious transaction report filed', 50);
    else if (cases.some((c) => c.status === 'open' || c.status === 'str_proposed')) add('Open AML case', 20);

    const score = factors.reduce((a, f) => a + f.points, 0);
    const level: AmlProfile['level'] = score >= 50 ? 'high' : score >= 25 ? 'medium' : 'low';
    const hit = screening.some((s) => s.result === 'hit');
    const edd = old?.edd && (old.edd.level === level || level !== 'high') ? old.edd : undefined;
    const frozen = old?.frozen;
    const p: AmlProfile = {
      id: smeId, smeId, level, score, factors, screening, policyVersion: this.d.policy.policyVersion, edd, frozen,
      status: hit ? 'prohibited' : frozen ? 'frozen' : level === 'high' && !edd ? 'edd_required' : 'ok',
      ratedAt: now(), ratedBy: actor, nextReviewOn: addDays(today, 365 * this.d.policy.reviewYears[level]),
      createdAt: old?.createdAt ?? now(), updatedAt: now(),
    };
    await this.d.store.amlProfiles.put(p);
    await this.d.store.audit.append({ actor, action: 'aml.rated', entity: 'sme', entityId: smeId, details: { level, score, status: p.status, policy: p.policyVersion } });
    if (hit && old?.status !== 'prohibited') {
      await this.raise({ smeId, rule: 'sanctions_hit', severity: 'critical', dedupeKey: `sanctions:${smeId}:${screening.filter((s) => s.result === 'hit').map((s) => s.entity).join(',')}`,
        summary: `Sanctions screening hit: ${screening.filter((s) => s.result === 'hit').map((s) => s.name).join(', ')}`, details: { screening } });
    }
    return p;
  }

  /** Reasons new business with this SME is held. Rates it first if it was never rated. */
  async holdReasons(smeId: string): Promise<string[]> {
    const p = (await this.profile(smeId)) ?? await this.rate(smeId, 'system:aml');
    return p.status === 'ok' ? [] : [UNDER_REVIEW];
  }

  // --- Two-person decisions: EDD, freeze and unfreeze, STR ---------------------------------------------------
  async proposeEdd(staff: Principal, smeId: string, edd: { sourceOfFunds: string; beneficialOwnersVerified: boolean; siteVisit?: string; notes?: string }) {
    const p = await this.profile(smeId);
    if (!p || p.status !== 'edd_required') throw conflict('This company does not need enhanced due diligence now');
    if (!edd.beneficialOwnersVerified) throw unprocessable('Beneficial owners must be verified before EDD can be approved');
    return this.d.approvals.propose('aml.high_risk_decision', 'aml_profile', smeId, { subject: 'edd', ...edd }, staff);
  }

  async proposeFreeze(staff: Principal, smeId: string, freeze: boolean, reason: string) {
    const p = (await this.profile(smeId)) ?? await this.rate(smeId, staff.subject);
    if (freeze && p.frozen) throw conflict('Already frozen');
    if (!freeze && !p.frozen) throw conflict('Not frozen');
    return this.d.approvals.propose('aml.high_risk_decision', 'aml_profile', smeId, { subject: freeze ? 'freeze' : 'unfreeze', reason }, staff);
  }

  private async applyDecision(a: Approval, checker: Principal) {
    if (a.entity === 'aml_case') return this.fileStr(a, checker);
    if (a.entity !== 'aml_profile') return;
    const p = (await this.profile(a.entityId))!;
    const subject = a.payload.subject;
    if (subject === 'edd') {
      p.edd = { sourceOfFunds: String(a.payload.sourceOfFunds), beneficialOwnersVerified: true, siteVisit: a.payload.siteVisit as string | undefined,
        notes: a.payload.notes as string | undefined, approvedBy: checker.subject, approvedAt: now(), level: p.level };
    } else if (subject === 'freeze') {
      p.frozen = { reason: String(a.payload.reason), by: checker.subject, at: now(), approvalId: a.id };
    } else if (subject === 'unfreeze') {
      p.frozen = undefined;
    }
    p.status = p.screening.some((s) => s.result === 'hit') ? 'prohibited' : p.frozen ? 'frozen' : p.level === 'high' && !p.edd ? 'edd_required' : 'ok';
    p.updatedAt = now();
    await this.d.store.amlProfiles.put(p);
    await this.d.store.audit.append({ actor: checker.subject, action: `aml.${subject}`, entity: 'sme', entityId: p.id, details: { maker: a.makerId, status: p.status } });
  }

  // --- Alerts -------------------------------------------------------------------------------------------------
  private async raise(a: Omit<AmlAlert, 'id' | 'ref' | 'status' | 'createdAt' | 'updatedAt'>): Promise<boolean> {
    if ((await this.d.store.amlAlerts.all()).some((x) => x.dedupeKey === a.dedupeKey)) return false;
    const id = this.d.store.newId();
    await this.d.store.amlAlerts.put({ ...a, id, ref: ref('ALR', id), status: 'open', createdAt: now(), updatedAt: now() });
    await this.d.store.audit.append({ actor: 'system:aml', action: 'aml.alert', entity: 'aml_alert', entityId: id, details: { rule: a.rule, severity: a.severity, smeId: a.smeId } });
    return true;
  }

  /** Daily: re-screen every company and owner; a new hit holds the company at once. */
  async screenAll(): Promise<{ screened: number; hits: number; reviewsDue: number }> {
    let screened = 0; let hits = 0; let reviewsDue = 0;
    for (const sme of (await this.d.store.smes.all()).filter((s) => ['in_review', 'active', 'suspended'].includes(s.status))) {
      const old = await this.profile(sme.id);
      const due = !old || old.nextReviewOn <= this.d.today();
      const p = await this.rate(sme.id, 'system:aml');
      screened++;
      if (due && old) reviewsDue++;
      if (p.status === 'prohibited' && old?.status !== 'prohibited') hits++;
    }
    return { screened, hits, reviewsDue };
  }

  /** Transaction monitoring over the collection account and the advances. Each finding is raised once. */
  async monitor(): Promise<{ alerts: number }> {
    const pol = this.d.policy;
    let alerts = 0;
    const today = this.d.today();
    const txs = await this.d.store.bankTransactions.all();

    for (const t of txs.filter((x) => x.status === 'matched' && x.matchedRequestId && x.payerName)) {
      const req = (await this.d.store.factoring.get(t.matchedRequestId!))!;
      const sme = (await this.d.store.smes.get(req.smeId))!;
      const expected = req.collectionRoute === 'undisclosed' ? [sme.legalName] : await this.buyerNames(req);
      const best = Math.max(0, ...expected.map((n) => nameSimilarity(n, t.payerName!)));
      if (best < 0.5) {
        if (await this.raise({ smeId: req.smeId, requestId: req.id, transactionId: t.id, rule: 'third_party_payer', severity: 'medium', dedupeKey: `third_party:${t.id}`,
          summary: `Advance ${req.reference} repaid by ${t.payerName}, who is not the expected payer`, details: { payer: t.payerName, expected, amount: toEgp(t.amountPiastres), valueDate: t.valueDate } })) alerts++;
      }
    }

    for (const req of await this.d.store.factoring.byStatus(['disbursed', 'settled', 'defaulted', 'written_off'])) {
      if (req.kind !== 'factoring') continue;
      const ledger = await this.d.store.ledger.byRequest(req.id);
      const sum = (k: string) => ledger.filter((e) => e.kind === k).reduce((a, e) => a + e.amountPiastres, 0);
      const received = txs.filter((t) => t.status === 'matched' && t.matchedRequestId === req.id).reduce((a, t) => a + t.amountPiastres, 0);
      const surplus = received - sum('repayment_interest') - sum('repayment_principal') - sum('recovery');
      if (surplus >= Math.max(pol.overpaymentMinPiastres, Math.round(req.advancePiastres * pol.overpaymentShareBps / 10_000))) {
        if (await this.raise({ smeId: req.smeId, requestId: req.id, rule: 'large_overpayment', severity: 'high', dedupeKey: `overpayment:${req.id}`,
          summary: `EGP ${toEgp(surplus).toLocaleString('en')} paid beyond what ${req.reference} owed, to be refunded`, details: { surplus: toEgp(surplus), advance: toEgp(req.advancePiastres) } })) alerts++;
      }
      const adv = ledger.find((e) => e.kind === 'advance');
      const repaidOn = ledger.filter((e) => e.kind === 'repayment_principal').map((e) => e.valueDate).sort().at(-1);
      if (adv && req.status === 'settled' && repaidOn && req.collectionRoute === 'undisclosed' && daysBetween(adv.valueDate, repaidOn) <= pol.quickRepaymentDays) {
        if (await this.raise({ smeId: req.smeId, requestId: req.id, rule: 'quick_repayment', severity: 'medium', dedupeKey: `quick:${req.id}`,
          summary: `${req.reference} was repaid in full ${daysBetween(adv.valueDate, repaidOn)} day(s) after payout`, details: { paidOut: adv.valueDate, repaid: repaidOn } })) alerts++;
      }
    }

    const unidentified = txs.filter((t) => t.status !== 'matched');
    for (const t of unidentified.filter((x) => x.amountPiastres >= pol.largeUnidentifiedPiastres)) {
      if (await this.raise({ rule: 'large_unidentified', severity: 'high', transactionId: t.id, dedupeKey: `large_unidentified:${t.id}`,
        summary: `Unidentified receipt of EGP ${toEgp(t.amountPiastres).toLocaleString('en')} from ${t.payerName ?? 'unknown payer'}`, details: { bankRef: t.bankRef, valueDate: t.valueDate } })) alerts++;
    }
    const byPayer = new Map<string, BankTransaction[]>();
    for (const t of unidentified.filter((x) => x.payerName && daysBetween(x.valueDate, today) <= pol.repeatedWindowDays)) {
      const k = t.payerName!.toLowerCase().replace(/\s+/g, ' ').trim();
      byPayer.set(k, [...(byPayer.get(k) ?? []), t]);
    }
    for (const [payer, list] of byPayer) {
      if (list.length < pol.repeatedUnidentifiedCount) continue;
      if (await this.raise({ rule: 'repeated_unidentified', severity: 'medium', dedupeKey: `repeated:${payer}:${list.map((t) => t.id).sort().join(',')}`,
        summary: `${list.length} unidentified receipts from ${list[0].payerName} in ${pol.repeatedWindowDays} days`, details: { total: toEgp(list.reduce((a, t) => a + t.amountPiastres, 0)), bankRefs: list.map((t) => t.bankRef) } })) alerts++;
    }
    return { alerts };
  }

  private async buyerNames(req: FactoringRequest) {
    const names = [];
    for (const id of req.invoiceIds) {
      const inv = await this.d.store.invoices.get(id);
      const cp = inv && await this.d.store.counterparties.get(inv.counterpartyId);
      if (cp) names.push(cp.legalName);
    }
    return names;
  }

  async alerts(status?: AmlAlert['status']) {
    return (status ? await this.d.store.amlAlerts.byStatus([status]) : await this.d.store.amlAlerts.all()).reverse();
  }

  async closeAlert(staff: Principal, alertId: string, reason: string) {
    const a = await this.d.store.amlAlerts.get(alertId);
    if (!a) throw notFound('Alert');
    if (a.status !== 'open') throw conflict(`Alert is ${a.status}`);
    if (a.severity === 'critical') throw conflict('A critical alert is closed through a case');
    Object.assign(a, { status: 'closed', closedBy: staff.subject, closeReason: reason, updatedAt: now() });
    await this.d.store.amlAlerts.put(a);
    await this.d.store.audit.append({ actor: staff.subject, action: 'aml.alert_closed', entity: 'aml_alert', entityId: a.id, details: { reason } });
    return a;
  }

  // --- Cases and STRs -------------------------------------------------------------------------------------------
  async openCase(staff: Principal, alertIds: string[], note: string): Promise<AmlCase> {
    const alerts = await Promise.all(alertIds.map((id) => this.d.store.amlAlerts.get(id)));
    if (alerts.some((a) => !a || a.status === 'closed' || a.status === 'in_case')) throw conflict('Every alert must exist and be open');
    const smes = [...new Set(alerts.map((a) => a!.smeId).filter(Boolean))];
    if (smes.length > 1) throw unprocessable('A case covers one company');
    const id = this.d.store.newId();
    const c: AmlCase = { id, ref: ref('CASE', id), smeId: smes[0], status: 'open', alertIds, openedBy: staff.subject,
      notes: [{ by: staff.subject, at: now(), text: note }], createdAt: now(), updatedAt: now() };
    await this.d.store.amlCases.put(c);
    for (const a of alerts) { a!.status = 'in_case'; a!.caseId = id; a!.updatedAt = now(); await this.d.store.amlAlerts.put(a!); }
    await this.d.store.audit.append({ actor: staff.subject, action: 'aml.case_opened', entity: 'aml_case', entityId: id, details: { alerts: alertIds.length } });
    if (c.smeId) await this.rate(c.smeId, staff.subject);
    return c;
  }

  async addNote(staff: Principal, caseId: string, text: string) {
    const c = await this.caseOf(caseId);
    c.notes.push({ by: staff.subject, at: now(), text }); c.updatedAt = now();
    await this.d.store.amlCases.put(c);
    return c;
  }

  async closeCase(staff: Principal, caseId: string, reason: string) {
    const c = await this.caseOf(caseId);
    if (c.status !== 'open') throw conflict(`Case is ${c.status}`);
    Object.assign(c, { status: 'closed_no_action', closedBy: staff.subject, closeReason: reason, updatedAt: now() });
    await this.d.store.amlCases.put(c);
    await this.d.store.audit.append({ actor: staff.subject, action: 'aml.case_closed', entity: 'aml_case', entityId: c.id, details: { reason } });
    if (c.smeId) await this.rate(c.smeId, staff.subject);
    return c;
  }

  /** The MLRO proposes a suspicious transaction report; a second compliance officer approves before it is filed with the EMLCU. */
  async proposeStr(staff: Principal, caseId: string, grounds: string, freeze: boolean) {
    const c = await this.caseOf(caseId);
    if (c.status !== 'open') throw conflict(`Case is ${c.status}`);
    const a = await this.d.approvals.propose('aml.high_risk_decision', 'aml_case', c.id, { subject: 'str', grounds, freeze }, staff);
    c.status = 'str_proposed'; c.str = { grounds, freeze, approvalId: a.id, proposedBy: staff.subject }; c.updatedAt = now();
    await this.d.store.amlCases.put(c);
    return a;
  }

  private async fileStr(a: Approval, checker: Principal) {
    const c = await this.caseOf(a.entityId);
    c.status = 'str_filed';
    c.str = { ...c.str!, approvedBy: checker.subject, filedAt: now() };
    c.updatedAt = now();
    await this.d.store.amlCases.put(c);
    await this.d.store.audit.append({ actor: checker.subject, action: 'aml.str_approved', entity: 'aml_case', entityId: c.id, details: { maker: a.makerId, freeze: c.str.freeze } });
    if (c.smeId) {
      const p = await this.rate(c.smeId, checker.subject);
      if (c.str.freeze && !p.frozen) {
        p.frozen = { reason: `STR ${c.ref}`, by: checker.subject, at: now(), approvalId: a.id };
        if (p.status !== 'prohibited') p.status = 'frozen';
        await this.d.store.amlProfiles.put(p);
      }
    }
  }

  async recordEmlcuRef(staff: Principal, caseId: string, emlcuRef: string) {
    const c = await this.caseOf(caseId);
    if (c.status !== 'str_filed') throw conflict('No approved STR on this case');
    c.str = { ...c.str!, emlcuRef }; c.updatedAt = now();
    await this.d.store.amlCases.put(c);
    await this.d.store.audit.append({ actor: staff.subject, action: 'aml.str_reference', entity: 'aml_case', entityId: c.id, details: { emlcuRef } });
    return c;
  }

  /** A rejected STR proposal sends the case back to open. */
  async strRejected(a: Approval) {
    if (a.entity !== 'aml_case') return;
    const c = await this.caseOf(a.entityId);
    c.status = 'open'; c.str = undefined; c.updatedAt = now();
    await this.d.store.amlCases.put(c);
  }

  async caseOf(id: string) {
    const c = await this.d.store.amlCases.get(id);
    if (!c) throw notFound('Case');
    return c;
  }

  async summary(from: string, to: string) {
    const inRange = (x: { createdAt: string }) => x.createdAt.slice(0, 10) >= from && x.createdAt.slice(0, 10) <= to;
    const profiles = await this.d.store.amlProfiles.all();
    const alerts = (await this.d.store.amlAlerts.all()).filter(inRange);
    const cases = await this.d.store.amlCases.all();
    const count = <T>(xs: T[], k: (x: T) => string) => xs.reduce<Record<string, number>>((m, x) => ({ ...m, [k(x)]: (m[k(x)] ?? 0) + 1 }), {});
    return {
      ratings: count(profiles, (p) => p.level), statuses: count(profiles, (p) => p.status),
      eddApproved: profiles.filter((p) => p.edd).length,
      alertsByRule: count(alerts, (a) => a.rule), alerts: alerts.length,
      casesOpened: cases.filter(inRange).length,
      strsFiled: cases.filter((c) => c.str?.filedAt && c.str.filedAt.slice(0, 10) >= from && c.str.filedAt.slice(0, 10) <= to).length,
    };
  }
}
