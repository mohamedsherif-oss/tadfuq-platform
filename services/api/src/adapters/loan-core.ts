// Boundary to the licensed loan-management core (the system of record for
// contracts, schedules and accounting entries). Tadfuq's own services decide
// and orchestrate; the core books. Swap the mock for the chosen vendor's API.

export interface BookingRequest {
  externalRef: string;
  smeId: string;
  product: 'factoring' | 'supplier_finance';
  principalPiastres: number;
  discountPiastres: number;
  feePiastres: number;
  disbursementDate: string;
  maturityDate: string;
  collateral: { etaInvoiceUuid: string; amountPiastres: number }[];
}

export interface LoanCore {
  book(req: BookingRequest): Promise<{ contractId: string }>;
}

export class MockLoanCore implements LoanCore {
  readonly booked: BookingRequest[] = [];
  reset() { this.booked.length = 0; }
  async book(req: BookingRequest) { this.booked.push(req); return { contractId: `LC-${req.externalRef}` }; }
}
