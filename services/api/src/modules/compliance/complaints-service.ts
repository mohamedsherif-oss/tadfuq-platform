import type { SmsSender } from '../../adapters/sms.js';
import type { Principal } from '../../auth/authenticate.js';
import type { CompliancePolicy } from '../../config/index.js';
import type { Complaint } from '../../domain/types.js';
import { addBusinessDays, addDays } from '../../lib/dates.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import type { Store } from '../../repositories/store.js';

export const COMPLAINT_CATEGORIES = ['financing_terms', 'fees_charges', 'payments', 'collections_conduct', 'data_privacy', 'service', 'other'] as const;

export interface ComplaintsDeps { store: Store; sms: SmsSender; policy: CompliancePolicy['complaints']; today: () => string }

const now = () => new Date().toISOString();
const ref = (id: string) => `CMP-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;

/**
 * Customer complaints (FRA consumer protection). Acknowledged at once with a
 * reference, answered within the set business days, escalated to level 2 when
 * the customer reopens it, and kept as a register for the FRA report.
 */
export class ComplaintsService {
  constructor(private readonly d: ComplaintsDeps) {}

  async create(smeId: string, p: Principal, input: { category: string; title: string; description: string; lang: 'en' | 'ar'; relatedReference?: string }) {
    const id = this.d.store.newId();
    const today = this.d.today();
    const c: Complaint = {
      id, ref: ref(id), smeId, status: 'open', raisedBy: p.subject, raisedByPhone: p.phone, ...input, level: 1,
      dueAt: `${addBusinessDays(today, this.d.policy.resolveBusinessDays)}T23:59:59.000Z`,
      events: [{ at: now(), by: p.subject, kind: 'received', visibleToCustomer: true }, { at: now(), by: 'system', kind: 'acknowledged', visibleToCustomer: true }],
      acknowledgedAt: now(), createdAt: now(), updatedAt: now(),
    };
    await this.d.store.complaints.put(c);
    await this.d.store.audit.append({ actor: p.subject, action: 'complaint.received', entity: 'complaint', entityId: id, details: { ref: c.ref, category: c.category } });
    await this.tell(c, input.lang === 'ar'
      ? `تدفق: استلمنا شكواك برقم ${c.ref}. سنرد عليك قبل ${c.dueAt!.slice(0, 10)}.`
      : `Tadfuq: we received your complaint ${c.ref}. We will answer by ${c.dueAt!.slice(0, 10)}.`);
    return this.customerView(c);
  }

  customerView(c: Complaint) {
    return {
      id: c.id, ref: c.ref, status: c.status, category: c.category, title: c.title, description: c.description, relatedReference: c.relatedReference,
      level: c.level, dueAt: c.dueAt, outcome: c.outcome, remedy: c.remedy, createdAt: c.createdAt, resolvedAt: c.resolvedAt,
      events: c.events.filter((e) => e.visibleToCustomer).map((e) => ({ at: e.at, kind: e.kind, text: e.text, by: e.by === c.raisedBy ? 'you' : 'tadfuq' })),
      canReopen: c.status === 'resolved' && !!c.resolvedAt && c.resolvedAt.slice(0, 10) >= addDays(this.d.today(), -this.d.policy.reopenDays),
    };
  }

  async forSme(smeId: string) { return (await this.d.store.complaints.bySme(smeId)).reverse().map((c) => this.customerView(c)); }

  async register(status?: string) {
    const rows = status ? await this.d.store.complaints.byStatus([status]) : await this.d.store.complaints.all();
    return rows.reverse().map((c) => ({ ...c, overdue: this.overdue(c) }));
  }

  private overdue(c: Complaint) { return ['open', 'in_progress', 'reopened'].includes(c.status) && !!c.dueAt && c.dueAt.slice(0, 10) < this.d.today(); }

  async get(id: string) {
    const c = await this.d.store.complaints.get(id);
    if (!c) throw notFound('Complaint');
    return c;
  }

  async assign(staff: Principal, id: string, assignee: string) {
    const c = await this.open(id);
    c.assignee = assignee; c.status = c.status === 'open' ? 'in_progress' : c.status;
    c.events.push({ at: now(), by: staff.subject, kind: 'assigned', text: assignee, visibleToCustomer: false });
    return this.save(c, staff.subject, 'complaint.assigned');
  }

  async note(staff: Principal, id: string, text: string, toCustomer: boolean) {
    const c = await this.open(id);
    c.events.push({ at: now(), by: staff.subject, kind: toCustomer ? 'response' : 'note', text, visibleToCustomer: toCustomer });
    if (c.status === 'open') c.status = 'in_progress';
    await this.save(c, staff.subject, toCustomer ? 'complaint.responded' : 'complaint.noted');
    if (toCustomer) await this.tell(c, c.lang === 'ar' ? `تدفق: رد جديد على شكواك ${c.ref}. راجعها في البوابة.` : `Tadfuq: there is a reply on your complaint ${c.ref} in the portal.`);
    return c;
  }

  async resolve(staff: Principal, id: string, outcome: NonNullable<Complaint['outcome']>, response: string, remedy?: string) {
    const c = await this.open(id);
    Object.assign(c, { status: 'resolved', outcome, remedy, resolvedAt: now() });
    c.events.push({ at: now(), by: staff.subject, kind: 'resolved', text: response, visibleToCustomer: true });
    await this.save(c, staff.subject, 'complaint.resolved');
    await this.tell(c, c.lang === 'ar'
      ? `تدفق: تم الرد النهائي على شكواك ${c.ref}. إذا لم تكن راضيًا يمكنك إعادة فتحها خلال ${this.d.policy.reopenDays} يومًا.`
      : `Tadfuq: your complaint ${c.ref} has a final answer in the portal. If you are not satisfied you can reopen it within ${this.d.policy.reopenDays} days.`);
    return c;
  }

  /** The customer is not satisfied: the complaint goes to level 2 (head of compliance) with a new deadline. */
  async reopen(smeId: string, p: Principal, id: string, reason: string) {
    const c = await this.get(id);
    if (c.smeId !== smeId) throw notFound('Complaint');
    if (!this.customerView(c).canReopen) throw conflict('This complaint can no longer be reopened');
    Object.assign(c, { status: 'reopened', level: 2, assignee: undefined, dueAt: `${addBusinessDays(this.d.today(), this.d.policy.resolveBusinessDays)}T23:59:59.000Z`, overdueFlagged: false });
    c.events.push({ at: now(), by: p.subject, kind: 'reopened', text: reason, visibleToCustomer: true });
    await this.save(c, p.subject, 'complaint.reopened');
    return this.customerView(c);
  }

  async closeByCustomer(smeId: string, p: Principal, id: string) {
    const c = await this.get(id);
    if (c.smeId !== smeId) throw notFound('Complaint');
    if (c.status !== 'resolved') throw conflict('Only an answered complaint can be closed');
    c.status = 'closed';
    c.events.push({ at: now(), by: p.subject, kind: 'closed', visibleToCustomer: true });
    await this.save(c, p.subject, 'complaint.closed');
    return this.customerView(c);
  }

  /** Daily: flag complaints past their deadline (once each), close answered ones after the reopen window. */
  async dailyRun(): Promise<{ overdue: number; closed: number }> {
    let overdue = 0; let closed = 0;
    for (const c of await this.d.store.complaints.byStatus(['open', 'in_progress', 'reopened', 'resolved'])) {
      if (this.overdue(c) && !c.overdueFlagged) {
        c.overdueFlagged = true; overdue++;
        await this.save(c, 'system:jobs', 'complaint.overdue');
      } else if (c.status === 'resolved' && c.resolvedAt && c.resolvedAt.slice(0, 10) < addDays(this.d.today(), -this.d.policy.reopenDays)) {
        c.status = 'closed'; closed++;
        c.events.push({ at: now(), by: 'system', kind: 'closed', visibleToCustomer: true });
        await this.save(c, 'system:jobs', 'complaint.closed');
      }
    }
    return { overdue, closed };
  }

  async stats(from: string, to: string) {
    const all = await this.d.store.complaints.all();
    const inRange = all.filter((c) => c.createdAt.slice(0, 10) >= from && c.createdAt.slice(0, 10) <= to);
    const resolved = all.filter((c) => c.resolvedAt && c.resolvedAt.slice(0, 10) >= from && c.resolvedAt.slice(0, 10) <= to);
    const count = <T>(xs: T[], k: (x: T) => string) => xs.reduce<Record<string, number>>((m, x) => ({ ...m, [k(x)]: (m[k(x)] ?? 0) + 1 }), {});
    return {
      received: inRange.length, resolved: resolved.length,
      resolvedOnTime: resolved.filter((c) => c.dueAt && c.resolvedAt! <= c.dueAt).length,
      byCategory: count(inRange, (c) => c.category), outcomes: count(resolved, (c) => c.outcome ?? 'none'),
      escalated: inRange.filter((c) => c.level === 2).length,
      openAtEnd: all.filter((c) => c.createdAt.slice(0, 10) <= to && (!c.resolvedAt || c.resolvedAt.slice(0, 10) > to)).length,
    };
  }

  private async open(id: string) {
    const c = await this.get(id);
    if (!['open', 'in_progress', 'reopened'].includes(c.status)) throw conflict(`Complaint is ${c.status}`);
    return c;
  }

  private async save(c: Complaint, actor: string, action: string) {
    c.updatedAt = now();
    await this.d.store.complaints.put(c);
    await this.d.store.audit.append({ actor, action, entity: 'complaint', entityId: c.id, details: { ref: c.ref, status: c.status, level: c.level } });
    return c;
  }

  private async tell(c: Complaint, text: string) {
    if (!c.raisedByPhone) return;
    await this.d.sms.send({ to: c.raisedByPhone, text, purpose: 'notice' }).catch(() => undefined);
  }
}

export const assertCategory = (c: string) => {
  if (!(COMPLAINT_CATEGORIES as readonly string[]).includes(c)) throw new AppError(422, 'unprocessable', 'Unknown category');
};
