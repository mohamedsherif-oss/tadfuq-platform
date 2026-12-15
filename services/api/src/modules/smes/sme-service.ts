import type { Sme } from '../../domain/types.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { isValidEgyptianIban, normalizeIban } from '../../lib/iban.js';
import type { Store } from '../../repositories/store.js';

export interface OnboardSmeInput {
  legalName: string;
  taxRegistrationNo: string;
  commercialRegistryNo?: string;
  etaOnboardedOn?: string;
  iscoreScore?: number;
  payoutIban?: string;
  etaCredentials?: { clientId: string; clientSecret: string };
}

export class SmeService {
  constructor(private readonly store: Store) {}

  async onboard(input: OnboardSmeInput, actor: string): Promise<Sme> {
    if (!/^\d{9}$/.test(input.taxRegistrationNo)) throw unprocessable('Tax registration number must be 9 digits');
    if (await this.store.smes.byTaxNo(input.taxRegistrationNo)) {
      throw conflict('An SME with this tax registration number already exists');
    }
    if (input.payoutIban && !isValidEgyptianIban(input.payoutIban)) throw unprocessable('Payout IBAN is not a valid Egyptian IBAN');
    const sme: Sme = {
      id: this.store.newId(),
      legalName: input.legalName,
      taxRegistrationNo: input.taxRegistrationNo,
      commercialRegistryNo: input.commercialRegistryNo,
      etaOnboardedOn: input.etaOnboardedOn,
      iscoreScore: input.iscoreScore,
      payoutIban: input.payoutIban ? normalizeIban(input.payoutIban) : undefined,
      etaCredentials: input.etaCredentials,
      kycStatus: 'pending',
      status: 'draft',
      createdAt: new Date().toISOString(),
    };
    await this.store.smes.put(sme);
    await this.store.audit.append({ actor, action: 'sme.onboarded', entity: 'sme', entityId: sme.id, details: { taxRegistrationNo: sme.taxRegistrationNo } });
    return sme;
  }

  /** Called when the eKYC provider returns a result (webhook in production). */
  async setKycStatus(smeId: string, status: Sme['kycStatus'], actor: string): Promise<Sme> {
    const sme = await this.get(smeId);
    sme.kycStatus = status;
    await this.store.smes.put(sme);
    await this.store.audit.append({ actor, action: 'sme.kyc_updated', entity: 'sme', entityId: sme.id, details: { status } });
    return sme;
  }

  async get(smeId: string): Promise<Sme> {
    const sme = await this.store.smes.get(smeId);
    if (!sme) throw notFound('SME');
    return sme;
  }

  /** Public view: never return ETA credentials. */
  static view(sme: Sme) {
    const { etaCredentials, ...rest } = sme;
    return { ...rest, etaConnected: Boolean(etaCredentials) };
  }
}
