// Payment execution boundary.
//
// Tadfuq never holds clients' money. Every transfer is executed by a partner
// bank (host-to-host or API) or a CBE-licensed payment service provider:
//   - factoring advances and supplier-finance payouts come from Tadfuq's bank line;
//   - "own funds" supplier payments are debited from the SME's own bank account
//     by the bank/PSP on the SME's instruction.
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
}

export class MockScreeningProvider implements ScreeningProvider {
  constructor(private readonly watchlist: string[] = []) {}
  async screen(name: string) {
    return this.watchlist.some((w) => name.toLowerCase().includes(w.toLowerCase())) ? 'hit' : 'clear';
  }
}
