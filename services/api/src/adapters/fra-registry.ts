// FRA digital factoring registry (run with e-finance).
// Before financing, a factor must check that an invoice is not already financed
// and then freeze it in its favour for the contract term. The FRA has not
// published a public API spec, so the live adapter is a stub to be completed
// once Tadfuq is onboarded to the registry.

export interface RegistryCheck { invoiceUuid: string; alreadyFinanced: boolean; frozenBy?: string }

export interface FactoringRegistry {
  check(invoiceUuid: string): Promise<RegistryCheck>;
  freeze(invoiceUuid: string, contractRef: string, until: string): Promise<{ freezeRef: string }>;
  release(freezeRef: string): Promise<void>;
}

export class InMemoryFactoringRegistry implements FactoringRegistry {
  private frozen = new Map<string, { ref: string; by: string }>();
  constructor(private readonly factorId = 'TADFUQ') {}

  /** Demo resets only. */
  reset() { this.frozen.clear(); }

  /** Simulates an invoice already financed by another factor. */
  markFinancedElsewhere(invoiceUuid: string) { this.frozen.set(invoiceUuid, { ref: `EXT-${invoiceUuid}`, by: 'OTHER-FACTOR' }); }

  async check(invoiceUuid: string) {
    const f = this.frozen.get(invoiceUuid);
    return { invoiceUuid, alreadyFinanced: Boolean(f), frozenBy: f?.by };
  }
  async freeze(invoiceUuid: string, contractRef: string) {
    if (this.frozen.has(invoiceUuid)) throw new Error(`Invoice ${invoiceUuid} is already frozen`);
    const ref = `FRZ-${contractRef.slice(0, 8)}-${invoiceUuid.slice(-8)}`;
    this.frozen.set(invoiceUuid, { ref, by: this.factorId });
    return { freezeRef: ref };
  }
  async release(freezeRef: string) {
    for (const [uuid, f] of this.frozen) if (f.ref === freezeRef) this.frozen.delete(uuid);
  }
}
