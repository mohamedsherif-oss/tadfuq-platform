// Credit insurance on receivables (decided 15 Dec 2026). Each advance is
// declared to the insurer at payout; a claim is filed at default. Insurer,
// premium and cover terms are open: the rate below is a placeholder.

export interface CoverRequest { requestId: string; smeTaxNo: string; buyerTaxNos: string[]; coveredPiastres: number; dueDate: string }
export interface CoverResult { insurer: string; policyRef: string; premiumPiastres: number }

export interface CreditInsurer {
  cover(req: CoverRequest): Promise<CoverResult>;
  claim(policyRef: string, amountPiastres: number, reason: string): Promise<{ claimRef: string; status: 'submitted' }>;
}

export class MockInsurer implements CreditInsurer {
  readonly covers: CoverRequest[] = [];
  readonly claims: { policyRef: string; amountPiastres: number }[] = [];
  constructor(private readonly premiumBps = 30) {}
  async cover(req: CoverRequest) {
    this.covers.push(req);
    return { insurer: 'mock-insurer', policyRef: `INS-${req.requestId.slice(0, 8)}`, premiumPiastres: Math.round((req.coveredPiastres * this.premiumBps) / 10_000) };
  }
  async claim(policyRef: string, amountPiastres: number) {
    this.claims.push({ policyRef, amountPiastres });
    return { claimRef: `CLM-${policyRef}`, status: 'submitted' as const };
  }
}
