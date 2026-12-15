import type { Principal } from '../../auth/authenticate.js';
import { can, type Permission } from '../../auth/permissions.js';
import type { Approval, ApprovalKind } from '../../domain/types.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import type { Store } from '../../repositories/store.js';

/** What happens once a request is approved. Runs inside the same transaction as the decision. */
export type Executor = (a: Approval, checker: Principal) => Promise<void>;

/** Which permission the checker needs for each kind of request. */
const CHECKER_PERMISSION: Partial<Record<ApprovalKind, Permission>> = {
  'credit.approve': 'credit.approve',
  'credit.change_terms': 'credit.approve',
  'payout_account.change': 'payout_account.approve',
  'settings.change': 'settings.approve',
  'staff.change': 'staff.approve',
  'payout.approve': 'payouts.approve',
  'payment.match': 'collections.approve',
  'writeoff.approve': 'writeoff.approve',
  'funding_line.change': 'funding.approve',
  'aml.high_risk_decision': 'aml.approve',
  'report.approve': 'reports.approve',
  'privacy.erasure': 'privacy.approve',
  'outsourcing.change': 'outsourcing.approve',
};

/**
 * Maker-checker. One person proposes; a different person with the checker
 * permission approves or rejects. The API refuses self-approval and so does
 * the database (approvals_four_eyes constraint).
 */
export class ApprovalService {
  /** Several modules may act on one kind (e.g. high-risk AML decisions); each checks the approval's entity. */
  private readonly executors = new Map<ApprovalKind, Executor[]>();
  private readonly onReject = new Map<ApprovalKind, Executor[]>();
  constructor(private readonly store: Store) {}

  register(kind: ApprovalKind, run: Executor, onReject?: Executor) {
    this.executors.set(kind, [...(this.executors.get(kind) ?? []), run]);
    if (onReject) this.onReject.set(kind, [...(this.onReject.get(kind) ?? []), onReject]);
  }

  async propose(kind: ApprovalKind, entity: string, entityId: string, payload: Record<string, unknown>, maker: Principal): Promise<Approval> {
    const open = (await this.store.approvals.pending()).find((a) => a.kind === kind && a.entityId === entityId);
    if (open) throw conflict('A request of this kind is already waiting for approval on this record');
    const a: Approval = {
      id: this.store.newId(), kind, entity, entityId, payload, status: 'pending',
      makerId: maker.subject, makerAt: new Date().toISOString(),
    };
    await this.store.transaction(async () => {
      await this.store.approvals.put(a);
      await this.store.audit.append({ actor: maker.subject, action: 'approval.proposed', entity, entityId, details: { approvalId: a.id, kind, payload } });
    });
    return a;
  }

  async decide(id: string, decision: 'approve' | 'reject', checker: Principal, reason?: string): Promise<Approval> {
    return this.store.transaction(async () => {
      const a = await this.store.approvals.get(id);
      if (!a) throw notFound('Approval request');
      if (a.status !== 'pending') throw conflict(`This request is already ${a.status}`);
      if (a.makerId === checker.subject) throw new AppError(403, 'four_eyes', 'You proposed this, so a different person must decide it');
      const perm = CHECKER_PERMISSION[a.kind];
      if (!perm || !can(checker.roles, perm, checker.realm)) throw new AppError(403, 'forbidden', 'Your role cannot decide this request');
      if (decision === 'reject' && !reason) throw new AppError(422, 'reason_required', 'Give a reason for rejecting');

      a.status = decision === 'approve' ? 'approved' : 'rejected';
      a.checkerId = checker.subject;
      a.checkerAt = new Date().toISOString();
      a.reason = reason;
      if (a.status === 'approved') {
        const runs = this.executors.get(a.kind);
        if (!runs?.length) throw new AppError(500, 'no_executor', `Nothing is registered to carry out ${a.kind}`);
        for (const run of runs) await run(a, checker);
      } else {
        for (const run of this.onReject.get(a.kind) ?? []) await run(a, checker);
      }
      await this.store.approvals.put(a);
      await this.store.audit.append({ actor: checker.subject, action: `approval.${a.status}`, entity: a.entity, entityId: a.entityId,
        details: { approvalId: a.id, kind: a.kind, maker: a.makerId, reason } });
      return a;
    });
  }

  async cancel(id: string, maker: Principal): Promise<Approval> {
    const a = await this.store.approvals.get(id);
    if (!a) throw notFound('Approval request');
    if (a.status !== 'pending') throw conflict(`This request is already ${a.status}`);
    if (a.makerId !== maker.subject) throw new AppError(403, 'forbidden', 'Only the person who proposed it can cancel it');
    a.status = 'cancelled';
    await this.store.approvals.put(a);
    await this.store.audit.append({ actor: maker.subject, action: 'approval.cancelled', entity: a.entity, entityId: a.entityId, details: { approvalId: a.id } });
    return a;
  }
}
