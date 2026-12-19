// Boundary to the loan-management core: the system of record for contracts,
// schedules, balances and loan accounting. Decision (15 Dec 2026): Apache
// Fineract (open source, self-hosted in Egypt). Tadfuq's factoring engine
// decides and orchestrates; Fineract books. Each advance is one Fineract loan
// with the discount and fee as charges collected at disbursement.

export interface BookingRequest {
  externalRef: string;               // our factoring request id; Fineract loan externalId
  smeId: string;
  smeName?: string;
  product: 'factoring' | 'supplier_finance';
  principalPiastres: number;
  discountPiastres: number;
  feePiastres: number;
  disbursementDate: string;          // YYYY-MM-DD
  maturityDate: string;              // YYYY-MM-DD
  collateral: { etaInvoiceUuid: string; amountPiastres: number }[];
}

export interface RepaymentRequest {
  contractId: string;
  amountPiastres: number;
  date: string;                      // YYYY-MM-DD
  reference: string;                 // bank reference; Fineract transaction externalId
}

export interface LoanCore {
  book(req: BookingRequest): Promise<{ contractId: string }>;
  recordRepayment(req: RepaymentRequest): Promise<{ transactionId: string }>;
  /** Write-off (FRA Decision 137): closes the contract's balance as a loss. */
  writeOff(contractId: string, date: string, note: string): Promise<{ transactionId: string }>;
  /** Money received after a write-off. */
  recordRecovery(req: RepaymentRequest): Promise<{ transactionId: string }>;
  /** Principal still owed on a contract, for the daily sub-ledger check. */
  principalOutstanding(contractId: string): Promise<number>;
}

export class MockLoanCore implements LoanCore {
  readonly booked: BookingRequest[] = [];
  readonly repayments: RepaymentRequest[] = [];
  async book(req: BookingRequest) {
    if (!this.booked.some((b) => b.externalRef === req.externalRef)) this.booked.push(req);
    return { contractId: `LC-${req.externalRef}` };
  }
  async recordRepayment(req: RepaymentRequest) { this.repayments.push(req); return { transactionId: `TX-${req.reference}` }; }
  readonly writeOffs: { contractId: string; date: string }[] = [];
  readonly recoveries: RepaymentRequest[] = [];
  async writeOff(contractId: string, date: string) { this.writeOffs.push({ contractId, date }); return { transactionId: `WO-${contractId}` }; }
  async recordRecovery(req: RepaymentRequest) { this.recoveries.push(req); return { transactionId: `RC-${req.reference}` }; }
  async principalOutstanding(contractId: string) {
    const b = this.booked.find((x) => `LC-${x.externalRef}` === contractId);
    if (!b || this.writeOffs.some((w) => w.contractId === contractId)) return 0;
    const repaid = this.repayments.filter((r) => r.contractId === contractId).reduce((a, r) => a + r.amountPiastres, 0);
    return Math.max(0, b.principalPiastres - repaid);
  }
}

export interface FineractConfig {
  baseUrl: string;                   // e.g. https://fineract:8443/fineract-provider/api/v1
  tenant: string;                    // Fineract-Platform-TenantId
  username: string;
  password: string;
  officeId: number;
  /** Loan products set up in Fineract for each Tadfuq product (0% interest, single repayment). */
  productIds: Record<BookingRequest['product'], number>;
  /** Flat charges collected at disbursement. */
  discountChargeId: number;
  feeChargeId: number;
  /** Fineract client legal form for companies (2 = entity). */
  entityLegalFormId?: number;
}

export class FineractError extends Error {
  constructor(readonly status: number, readonly body: unknown, what: string) {
    super(`Fineract ${what} failed (HTTP ${status}): ${describe(body)}`);
  }
}

/** Apache Fineract REST adapter (v1 API). */
export class FineractLoanCore implements LoanCore {
  constructor(private readonly cfg: FineractConfig, private readonly http: typeof fetch = fetch) {}

  async book(req: BookingRequest): Promise<{ contractId: string }> {
    // Idempotent: a retry finds the loan created the first time.
    const existing = await this.call<{ id: number; status?: { active?: boolean } }>('GET', `/loans/external-id/${enc(req.externalRef)}`, undefined, true);
    if (existing) {
      if (!existing.status?.active) await this.approveAndDisburse(existing.id, req);
      return { contractId: String(existing.id) };
    }
    const clientId = await this.ensureClient(req.smeId, req.smeName ?? `SME ${req.smeId.slice(0, 8)}`, req.disbursementDate);
    const days = dayDiff(req.disbursementDate, req.maturityDate);
    if (days < 1) throw new Error('Maturity must be after disbursement');
    const loan = await this.call<{ loanId: number }>('POST', '/loans', {
      ...FMT,
      externalId: req.externalRef,
      clientId,
      productId: this.cfg.productIds[req.product],
      loanType: 'individual',
      principal: amount(req.principalPiastres),
      loanTermFrequency: days,
      loanTermFrequencyType: 0,          // days
      numberOfRepayments: 1,
      repaymentEvery: days,
      repaymentFrequencyType: 0,         // days
      interestRatePerPeriod: 0,          // pricing is taken up front as charges
      amortizationType: 1,
      interestType: 1,
      interestCalculationPeriodType: 1,
      transactionProcessingStrategyCode: 'mifos-standard-strategy',
      expectedDisbursementDate: req.disbursementDate,
      submittedOnDate: req.disbursementDate,
      charges: [
        { chargeId: this.cfg.discountChargeId, amount: amount(req.discountPiastres) },
        { chargeId: this.cfg.feeChargeId, amount: amount(req.feePiastres) },
      ].filter((c) => c.amount !== '0.00'),
    }, false, `book-${req.externalRef}`);
    await this.approveAndDisburse(loan!.loanId, req);
    return { contractId: String(loan!.loanId) };
  }

  async recordRepayment(r: RepaymentRequest): Promise<{ transactionId: string }> {
    const res = await this.call<{ resourceId: number }>('POST', `/loans/${enc(r.contractId)}/transactions?command=repayment`, {
      ...FMT, transactionDate: r.date, transactionAmount: amount(r.amountPiastres), externalId: r.reference,
      note: `Repayment ${r.reference}`,
    }, false, `repay-${r.reference}`);
    return { transactionId: String(res!.resourceId) };
  }

  async writeOff(contractId: string, date: string, note: string): Promise<{ transactionId: string }> {
    const res = await this.call<{ resourceId: number }>('POST', `/loans/${enc(contractId)}/transactions?command=writeoff`,
      { ...FMT, transactionDate: date, note }, false, `writeoff-${contractId}`);
    return { transactionId: String(res!.resourceId) };
  }

  async recordRecovery(r: RepaymentRequest): Promise<{ transactionId: string }> {
    const res = await this.call<{ resourceId: number }>('POST', `/loans/${enc(r.contractId)}/transactions?command=recoverypayment`, {
      ...FMT, transactionDate: r.date, transactionAmount: amount(r.amountPiastres), externalId: r.reference,
    }, false, `recovery-${r.reference}`);
    return { transactionId: String(res!.resourceId) };
  }

  async principalOutstanding(contractId: string): Promise<number> {
    const loan = await this.call<{ summary?: { principalOutstanding?: number | string } }>('GET', `/loans/${enc(contractId)}?associations=`);
    return piastres(String(loan?.summary?.principalOutstanding ?? '0'));
  }

  private async approveAndDisburse(loanId: number, req: BookingRequest) {
    await this.call('POST', `/loans/${loanId}?command=approve`, { ...FMT, approvedOnDate: req.disbursementDate, expectedDisbursementDate: req.disbursementDate },
      false, `approve-${req.externalRef}`);
    await this.call('POST', `/loans/${loanId}?command=disburse`, { ...FMT, actualDisbursementDate: req.disbursementDate, transactionAmount: amount(req.principalPiastres) },
      false, `disburse-${req.externalRef}`);
  }

  private async ensureClient(smeId: string, name: string, onDate: string): Promise<number> {
    const found = await this.call<{ id: number }>('GET', `/clients/external-id/${enc(smeId)}`, undefined, true);
    if (found) return found.id;
    const created = await this.call<{ clientId: number }>('POST', '/clients', {
      ...FMT, officeId: this.cfg.officeId, legalFormId: this.cfg.entityLegalFormId ?? 2, fullname: name,
      externalId: smeId, active: true, activationDate: onDate, submittedOnDate: onDate,
    }, false, `client-${smeId}`);
    return created!.clientId;
  }

  private async call<T>(method: string, path: string, body?: unknown, allow404 = false, idempotencyKey?: string): Promise<T | undefined> {
    const res = await this.http(`${this.cfg.baseUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${this.cfg.username}:${this.cfg.password}`).toString('base64')}`,
        'fineract-platform-tenantid': this.cfg.tenant,
        'content-type': 'application/json',
        accept: 'application/json',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (allow404 && res.status === 404) return undefined;
    const data = await res.json().catch(() => undefined);
    if (!res.ok) throw new FineractError(res.status, data, `${method} ${path.split('?')[0]}`);
    return data as T;
  }
}

const FMT = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const enc = encodeURIComponent;
/** Piastres to a decimal string ("1234.56"): no floating point anywhere. */
export function amount(piastres: number): string {
  if (!Number.isInteger(piastres) || piastres < 0) throw new Error(`Bad amount ${piastres}`);
  return `${Math.trunc(piastres / 100)}.${String(piastres % 100).padStart(2, '0')}`;
}
/** A decimal amount from an outside system ("1234.5") to piastres, without floating point. */
export function piastres(decimal: string): number {
  const m = /^(-?)(\d+)(?:\.(\d{1,2})\d*)?$/.exec(decimal.trim());
  if (!m) throw new Error(`Bad decimal amount ${decimal}`);
  const v = Number(m[2]) * 100 + Number((m[3] ?? '0').padEnd(2, '0'));
  return m[1] ? -v : v;
}
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
function describe(body: unknown): string {
  const b = body as { defaultUserMessage?: string; errors?: { defaultUserMessage?: string }[] } | undefined;
  return b?.errors?.map((e) => e.defaultUserMessage).join('; ') || b?.defaultUserMessage || 'no details';
}
