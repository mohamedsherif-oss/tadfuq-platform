// Payment execution boundary.
//
// Every transfer is executed by a partner bank (host-to-host or API) or a
// CBE-licensed payment service provider:
//   - factoring advances are paid from Tadfuq's own accounts / funding lines
//     (decision of 15 Dec 2026, licensing to be confirmed by counsel);
//   - "own funds" supplier payments are debited from the SME's own bank account
//     by its bank, under a debit mandate the SME signs. Tadfuq never holds that money.
// Each partner gets its own adapter implementing this interface.

export interface TransferInstruction {
  reference: string;                 // our idempotency key
  debit:
    | { kind: 'tadfuq_credit_line'; lineId: string }
    | { kind: 'tadfuq_account'; account: 'operating' | 'collection' }
    | { kind: 'sme_account'; smeId: string };
  creditIban: string;
  beneficiaryName: string;
  amountPiastres: number;
  narrative: string;
  executionDate: string;             // YYYY-MM-DD
}

export interface TransferResult { providerRef: string; status: 'accepted' | 'rejected'; reason?: string }

export interface PaymentProvider {
  /** Confirms the account exists and the name matches (bank name-check / account verification). */
  verifyAccount(iban: string, accountName: string): Promise<{ verified: boolean; reason?: string }>;
  submitTransfer(instruction: TransferInstruction): Promise<TransferResult>;
  getStatus(providerRef: string): Promise<'pending' | 'paid' | 'failed'>;
  /** Registers the SME's signed debit mandate with the bank holding its account. */
  registerMandate(m: { mandateId: string; smeId: string; iban: string; dailyLimitPiastres: number; signatureRef: string }): Promise<{ providerRef: string; status: 'active' | 'rejected'; reason?: string }>;
  revokeMandate(providerRef: string): Promise<void>;
}

/** Sanctions / AML screening of a beneficiary (usually bundled by the eKYC provider). */
export interface ScreeningProvider {
  screen(name: string, taxId: string): Promise<'clear' | 'hit'>;
}

export class MockPaymentProvider implements PaymentProvider {
  readonly submitted: TransferInstruction[] = [];
  private statuses = new Map<string, 'pending' | 'paid' | 'failed'>();

  async verifyAccount(_iban: string, accountName: string) {
    return accountName.trim().length > 2 ? { verified: true } : { verified: false, reason: 'name mismatch' };
  }
  async submitTransfer(i: TransferInstruction): Promise<TransferResult> {
    const dup = this.submitted.find((s) => s.reference === i.reference);
    const providerRef = `MOCK-${i.reference}`;
    if (!dup) { this.submitted.push(i); this.statuses.set(providerRef, 'pending'); }
    return { providerRef, status: 'accepted' };
  }
  async getStatus(ref: string) { return this.statuses.get(ref) ?? 'failed'; }
  settle(ref: string) { this.statuses.set(ref, 'paid'); }
  fail(ref: string) { this.statuses.set(ref, 'failed'); }
  readonly mandates = new Map<string, 'active' | 'revoked'>();
  async registerMandate(m: { mandateId: string }) {
    const providerRef = `MOCK-MANDATE-${m.mandateId.slice(0, 8)}`;
    this.mandates.set(providerRef, 'active');
    return { providerRef, status: 'active' as const };
  }
  async revokeMandate(ref: string) { this.mandates.set(ref, 'revoked'); }
}

export class MockScreeningProvider implements ScreeningProvider {
  constructor(private readonly watchlist: string[] = []) {}
  async screen(name: string) {
    return this.watchlist.some((w) => name.toLowerCase().includes(w.toLowerCase())) ? 'hit' : 'clear';
  }
}
