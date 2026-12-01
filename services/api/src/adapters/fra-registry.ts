// FRA digital factoring registry (run with e-finance).
// Before financing, a factor must check that an invoice is not already financed
// and then freeze it in its favour for the contract term. The FRA has not
// published a public API spec, so the live adapter is a stub to be completed
// once Tadfuq is onboarded to the registry.

export interface RegistryCheck { invoiceUuid: string; alreadyFinanced: boolean; frozenBy?: string; registered?: boolean }

export interface FactoringRegistry {
  check(invoiceUuid: string): Promise<RegistryCheck>;
  freeze(invoiceUuid: string, contractRef: string, until: string): Promise<{ freezeRef: string }>;
  release(freezeRef: string): Promise<void>;
}

export class InMemoryFactoringRegistry implements FactoringRegistry {
  private frozen = new Map<string, { ref: string; by: string }>();
  private missing = new Set<string>();
  constructor(private readonly factorId = 'TADFUQ') {}

  /** Simulates an invoice already financed by another factor. */
  markFinancedElsewhere(invoiceUuid: string) { this.frozen.set(invoiceUuid, { ref: `EXT-${invoiceUuid}`, by: 'OTHER-FACTOR' }); }

  /** Simulates an invoice the ETA has not yet passed to the registry. */
  markNotRegistered(invoiceUuid: string) { this.missing.add(invoiceUuid); }

  async check(invoiceUuid: string) {
    const f = this.frozen.get(invoiceUuid);
    return { invoiceUuid, alreadyFinanced: Boolean(f && f.by !== this.factorId), frozenBy: f?.by, registered: !this.missing.has(invoiceUuid) };
  }
  async freeze(invoiceUuid: string, contractRef: string) {
    if (this.frozen.has(invoiceUuid)) throw new Error(`Invoice ${invoiceUuid} is already frozen`);
    const ref = `FRZ-${contractRef}-${invoiceUuid.slice(0, 8)}`;
    this.frozen.set(invoiceUuid, { ref, by: this.factorId });
    return { freezeRef: ref };
  }
  async release(freezeRef: string) {
    for (const [uuid, f] of this.frozen) if (f.ref === freezeRef) this.frozen.delete(uuid);
  }
}
