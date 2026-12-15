import type { Principal } from '../../auth/authenticate.js';
import type { CompliancePolicy } from '../../config/index.js';
import type { Approval, Consent, DataBreach, DataRequest, Vendor } from '../../domain/types.js';
import { addDays } from '../../lib/dates.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import type { Store } from '../../repositories/store.js';
import type { ApprovalService } from '../approvals/approval-service.js';

export interface PrivacyDeps { store: Store; approvals: ApprovalService; policy: CompliancePolicy['privacy']; today: () => string }

const now = () => new Date().toISOString();
const ref = (p: string, id: string) => `${p}-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
const ERASED_PHONE = '+200000000000';

/**
 * Data protection (Law 151/2020 and its executive regulations; FRA Decrees 139 and 141):
 * consent history, data subject requests (access, correction, erasure, objection) with
 * deadlines, erasure decided by two people and limited by legal retention, the personal
 * data breach register with the 72-hour notification clock, and the outsourcing register.
 */
export class PrivacyService {
  constructor(private readonly d: PrivacyDeps) {
    d.approvals.register('privacy.erasure', (a, checker) => this.erase(a, checker), (a) => this.erasureRejected(a));
    d.approvals.register('outsourcing.change', (a, checker) => this.applyVendor(a, checker));
  }

  // --- Consents ---------------------------------------------------------------------------------------------
  async recordConsent(p: Principal, purpose: Consent['purpose'], granted: boolean, version: string, channel: string) {
    if (purpose === 'privacy_notice' && version !== this.d.policy.privacyNoticeVersion) throw unprocessable(`The current privacy notice is ${this.d.policy.privacyNoticeVersion}`);
    const id = this.d.store.newId();
    const c: Consent = { id, subject: p.subject, status: granted ? 'granted' : 'withdrawn', purpose, version, channel, createdAt: now(), updatedAt: now() };
    await this.d.store.consents.put(c);
    await this.d.store.audit.append({ actor: p.subject, action: granted ? 'consent.granted' : 'consent.withdrawn', entity: 'consent', entityId: id, details: { purpose, version } });
    return c;
  }

  /** The latest choice for each purpose, and whether the current privacy notice still needs accepting. */
  async consents(subject: string) {
    const latest = new Map<string, Consent>();
    for (const c of await this.d.store.consents.bySubject(subject)) latest.set(c.purpose, c);
    const notice = latest.get('privacy_notice');
    return {
      current: [...latest.values()].map((c) => ({ purpose: c.purpose, granted: c.status === 'granted', version: c.version, at: c.createdAt })),
      privacyNotice: { version: this.d.policy.privacyNoticeVersion, accepted: notice?.status === 'granted' && notice.version === this.d.policy.privacyNoticeVersion },
    };
  }

  async hasConsent(subject: string, purpose: Consent['purpose']) {
    const all = (await this.d.store.consents.bySubject(subject)).filter((c) => c.purpose === purpose);
    return all.at(-1)?.status === 'granted';
  }

  // --- Data subject requests ----------------------------------------------------------------------------------
  async request(p: Principal, type: DataRequest['type'], details: string) {
    const open = (await this.d.store.dataRequests.bySubject(p.subject)).find((r) => r.type === type && ['open', 'erasure_pending_approval'].includes(r.status));
    if (open) throw conflict(`You already have an open ${type} request (${open.ref})`);
    const id = this.d.store.newId();
    const r: DataRequest = { id, ref: ref('DSR', id), subject: p.subject, phone: p.phone, type, details, status: 'open',
      dueAt: `${addDays(this.d.today(), this.d.policy.requestDays)}T23:59:59.000Z`, createdAt: now(), updatedAt: now() };
    await this.d.store.dataRequests.put(r);
    await this.d.store.audit.append({ actor: p.subject, action: 'privacy.request', entity: 'data_request', entityId: id, details: { type, ref: r.ref } });
    return this.view(r);
  }

  view(r: DataRequest) {
    return { id: r.id, ref: r.ref, type: r.type, status: r.status, details: r.details, dueAt: r.dueAt, response: r.response, closedAt: r.closedAt, exportReady: !!r.export, createdAt: r.createdAt };
  }

  async mine(subject: string) { return (await this.d.store.dataRequests.bySubject(subject)).reverse().map((r) => this.view(r)); }

  async queue() { return (await this.d.store.dataRequests.all()).reverse().map((r) => ({ ...this.view(r), subject: r.subject, overdue: this.overdue(r) })); }

  private overdue(r: DataRequest) { return ['open', 'erasure_pending_approval'].includes(r.status) && !!r.dueAt && r.dueAt.slice(0, 10) < this.d.today(); }

  /** Everything Tadfuq holds that is about this person, as one document. */
  async exportFor(subject: string) {
    const [companies, buyers, banks, consents, signIns, requests, complaints] = await Promise.all([
      this.d.store.companyUsers.bySubject(subject), this.d.store.buyerUsers.bySubject(subject), this.d.store.bankUsers.bySubject(subject),
      this.d.store.consents.bySubject(subject), this.d.store.signIns.bySubject(subject, 200), this.d.store.dataRequests.bySubject(subject),
      this.d.store.complaints.all(),
    ]);
    const companyNames = await Promise.all(companies.map(async (u) => (await this.d.store.smes.get(u.smeId))?.legalName));
    return {
      generatedAt: now(), subject,
      profiles: [
        ...companies.map((u, i) => ({ kind: 'company_user', company: companyNames[i], role: u.role, fullName: u.fullName, phone: u.phone, email: u.email, since: u.createdAt })),
        ...buyers.map((u) => ({ kind: 'buyer_user', role: u.role, fullName: u.fullName, phone: u.phone, email: u.email, since: u.createdAt })),
        ...banks.map((u) => ({ kind: 'bank_user', role: u.role, fullName: u.fullName, phone: u.phone, email: u.email, since: u.createdAt })),
      ],
      consents: consents.map((c) => ({ purpose: c.purpose, granted: c.status === 'granted', version: c.version, at: c.createdAt })),
      signIns: signIns.map((e) => ({ ...e })),
      dataRequests: requests.map((r) => ({ ref: r.ref, type: r.type, status: r.status, at: r.createdAt })),
      complaints: complaints.filter((c) => c.raisedBy === subject).map((c) => ({ ref: c.ref, title: c.title, status: c.status, at: c.createdAt })),
      note: 'Company records (invoices, financing, payments) belong to the company; its authorised users can download them in the portal.',
    };
  }

  async complete(staff: Principal, id: string, response: string) {
    const r = await this.openRequest(id);
    if (r.type === 'erasure') throw conflict('Erasure requests are decided with /erasure');
    if (r.type === 'access') r.export = await this.exportFor(r.subject!);
    Object.assign(r, { status: 'completed', response, handledBy: staff.subject, closedAt: now(), updatedAt: now() });
    await this.d.store.dataRequests.put(r);
    await this.d.store.audit.append({ actor: staff.subject, action: 'privacy.request_completed', entity: 'data_request', entityId: r.id, details: { type: r.type } });
    return this.view(r);
  }

  async refuse(staff: Principal, id: string, response: string) {
    const r = await this.openRequest(id);
    Object.assign(r, { status: 'refused', response, handledBy: staff.subject, closedAt: now(), updatedAt: now() });
    await this.d.store.dataRequests.put(r);
    await this.d.store.audit.append({ actor: staff.subject, action: 'privacy.request_refused', entity: 'data_request', entityId: r.id, details: { type: r.type } });
    return this.view(r);
  }

  /**
   * Erasure: refused while the law requires the records (AML Law 80/2002 and FRA record
   * rules: the retention period after the business relationship ends); otherwise
   * proposed for a second person's approval, then the person's details are replaced.
   */
  async decideErasure(staff: Principal, id: string) {
    const r = await this.openRequest(id);
    if (r.type !== 'erasure') throw conflict('Not an erasure request');
    const holds = await this.retentionHolds(r.subject!);
    if (holds.length) {
      return this.refuse(staff, id, `We must keep records about you until ${holds.sort().at(-1)} under Egypt's anti-money-laundering law and FRA record rules (${this.d.policy.retentionYears} years after the business relationship ends). We will delete them then. Marketing use has been stopped.`);
    }
    const a = await this.d.approvals.propose('privacy.erasure', 'data_request', r.id, { subject: r.subject }, staff);
    r.status = 'erasure_pending_approval'; r.handledBy = staff.subject; r.updatedAt = now();
    await this.d.store.dataRequests.put(r);
    return { request: this.view(r), approvalId: a.id };
  }

  /** Until when each company this person acts for must keep its records. */
  private async retentionHolds(subject: string): Promise<string[]> {
    const out: string[] = [];
    for (const u of await this.d.store.companyUsers.bySubject(subject)) {
      const reqs = await this.d.store.factoring.bySme(u.smeId);
      const pays = await this.d.store.supplierPayments.bySme(u.smeId);
      if (!reqs.length && !pays.length) continue;
      const live = reqs.some((x) => !['settled', 'written_off', 'expired', 'cancelled', 'declined'].includes(x.status));
      const lastDay = [...reqs.map((x) => (x.closedAt ?? x.createdAt).slice(0, 10)), ...pays.map((p) => p.createdAt.slice(0, 10))].sort().at(-1)!;
      const until = addDays(live ? this.d.today() : lastDay, 365 * this.d.policy.retentionYears);
      if (until > this.d.today()) out.push(until);
    }
    return out;
  }

  private async erase(a: Approval, checker: Principal) {
    if (a.entity !== 'data_request') return;
    const r = (await this.d.store.dataRequests.get(a.entityId))!;
    const subject = r.subject!;
    for (const u of await this.d.store.companyUsers.bySubject(subject)) {
      await this.d.store.companyUsers.put({ ...u, fullName: 'Erased user', email: undefined, phone: ERASED_PHONE, status: 'removed', updatedAt: now() });
    }
    for (const u of await this.d.store.buyerUsers.bySubject(subject)) {
      await this.d.store.buyerUsers.put({ ...u, fullName: 'Erased user', email: undefined, phone: ERASED_PHONE, status: 'removed', updatedAt: now() });
    }
    for (const u of await this.d.store.bankUsers.bySubject(subject)) {
      await this.d.store.bankUsers.put({ ...u, fullName: 'Erased user', email: undefined, phone: ERASED_PHONE, status: 'removed', updatedAt: now() });
    }
    Object.assign(r, { status: 'completed', phone: undefined, response: 'Your personal details were erased.', closedAt: now(), updatedAt: now() });
    await this.d.store.dataRequests.put(r);
    await this.d.store.audit.append({ actor: checker.subject, action: 'privacy.erased', entity: 'data_request', entityId: r.id, details: { maker: a.makerId } });
  }

  private async erasureRejected(a: Approval) {
    if (a.entity !== 'data_request') return;
    const r = (await this.d.store.dataRequests.get(a.entityId))!;
    r.status = 'open'; r.updatedAt = now();
    await this.d.store.dataRequests.put(r);
  }

  private async openRequest(id: string) {
    const r = await this.d.store.dataRequests.get(id);
    if (!r) throw notFound('Request');
    if (r.status !== 'open') throw conflict(`Request is ${r.status}`);
    return r;
  }

  async exportOf(subject: string, id: string) {
    const r = await this.d.store.dataRequests.get(id);
    if (!r || r.subject !== subject || !r.export) throw notFound('Export');
    return r.export;
  }

  // --- Personal data breaches ---------------------------------------------------------------------------------
  async recordBreach(staff: Principal, b: { discoveredAt: string; description: string; dataCategories: string[]; recordsAffected: number; containment: string }) {
    const id = this.d.store.newId();
    const due = new Date(Date.parse(b.discoveredAt) + this.d.policy.breachNotifyHours * 3_600_000).toISOString();
    const x: DataBreach = { id, ref: ref('BRC', id), status: 'open', ...b, reportedBy: staff.subject, dueAt: due, createdAt: now(), updatedAt: now() };
    await this.d.store.breaches.put(x);
    await this.d.store.audit.append({ actor: staff.subject, action: 'breach.recorded', entity: 'data_breach', entityId: id, details: { ref: x.ref, recordsAffected: b.recordsAffected, notifyBy: due } });
    return x;
  }

  async updateBreach(staff: Principal, id: string, u: { pdpcRef?: string; customersNotified?: boolean; close?: boolean; lessons?: string }) {
    const x = await this.d.store.breaches.get(id);
    if (!x) throw notFound('Breach');
    if (x.status === 'closed') throw conflict('Breach is closed');
    if (u.pdpcRef) { x.pdpcRef = u.pdpcRef; x.pdpcNotifiedAt = now(); x.status = 'pdpc_notified'; }
    if (u.customersNotified) x.customersNotifiedAt = now();
    if (u.lessons) x.lessons = u.lessons;
    if (u.close) {
      if (!x.pdpcNotifiedAt) throw unprocessable('Record the notification to the Personal Data Protection Center first');
      x.status = 'closed'; x.closedAt = now();
    }
    x.updatedAt = now();
    await this.d.store.breaches.put(x);
    await this.d.store.audit.append({ actor: staff.subject, action: 'breach.updated', entity: 'data_breach', entityId: id, details: { status: x.status, pdpcRef: x.pdpcRef } });
    return x;
  }

  async breaches() {
    return (await this.d.store.breaches.all()).reverse().map((b) => ({ ...b, notificationOverdue: b.status === 'open' && !!b.dueAt && b.dueAt < now() }));
  }

  // --- Outsourcing register (FRA Decree 141) and data residency (Decree 139) ------------------------------------
  async proposeVendor(staff: Principal, v: Omit<Vendor, 'id' | 'createdAt' | 'updatedAt' | 'status'> & { id?: string; status?: Vendor['status'] }) {
    if (v.id && !(await this.d.store.vendors.get(v.id))) throw notFound('Vendor');
    return this.d.approvals.propose('outsourcing.change', 'vendor', v.id ?? `new:${v.name}`, v as unknown as Record<string, unknown>, staff);
  }

  private async applyVendor(a: Approval, checker: Principal) {
    const p = a.payload as unknown as Vendor;
    const old = p.id ? await this.d.store.vendors.get(p.id) : undefined;
    const v: Vendor = { ...(old ?? {}), ...p, id: old?.id ?? this.d.store.newId(), status: p.status ?? 'active', createdAt: old?.createdAt ?? now(), updatedAt: now() };
    await this.d.store.vendors.put(v);
    await this.d.store.audit.append({ actor: checker.subject, action: old ? 'vendor.changed' : 'vendor.added', entity: 'vendor', entityId: v.id, details: { name: v.name, maker: a.makerId } });
  }

  async vendors() { return (await this.d.store.vendors.all()).filter((v) => v.status === 'active'); }

  /** Decree 139: customer data may be stored only in Egypt. */
  async residency() {
    const vendors = await this.vendors();
    const violations = vendors.filter((v) => v.storesCustomerData && v.location.country !== 'EG')
      .map((v) => ({ vendor: v.name, service: v.service, location: v.location, problem: 'Stores customer data outside Egypt (FRA Decree 139)' }));
    const unnotified = vendors.filter((v) => v.critical && !v.fraNotifiedOn).map((v) => ({ vendor: v.name, service: v.service, problem: 'Critical outsourcing not yet notified to the FRA (Decree 141)' }));
    return { ok: !violations.length && !unnotified.length, violations, unnotified, vendors: vendors.length };
  }

  // --- Daily ----------------------------------------------------------------------------------------------------
  async dailyRun(): Promise<{ overdueRequests: number; overdueBreaches: number }> {
    let overdueRequests = 0; let overdueBreaches = 0;
    for (const r of await this.d.store.dataRequests.byStatus(['open', 'erasure_pending_approval'])) {
      if (this.overdue(r) && !r.overdueFlagged) {
        r.overdueFlagged = true; r.updatedAt = now(); overdueRequests++;
        await this.d.store.dataRequests.put(r);
        await this.d.store.audit.append({ actor: 'system:jobs', action: 'privacy.request_overdue', entity: 'data_request', entityId: r.id, details: { ref: r.ref } });
      }
    }
    for (const b of await this.d.store.breaches.byStatus(['open'])) {
      if (b.dueAt && b.dueAt < now() && !b.overdueFlagged) {
        b.overdueFlagged = true; b.updatedAt = now(); overdueBreaches++;
        await this.d.store.breaches.put(b);
        await this.d.store.audit.append({ actor: 'system:jobs', action: 'breach.notification_overdue', entity: 'data_breach', entityId: b.id, details: { ref: b.ref } });
      }
    }
    return { overdueRequests, overdueBreaches };
  }
}

export const assertCustomer = (p: Principal) => {
  if (p.realm !== 'customers') throw new AppError(403, 'forbidden', 'For customers');
};
