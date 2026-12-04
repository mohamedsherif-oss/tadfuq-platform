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

  onboard(input: OnboardSmeInput, actor: string): Sme {
    if (!/^\d{9}$/.test(input.taxRegistrationNo)) throw unprocessable('Tax registration number must be 9 digits');
    if (this.store.smes.all().some((s) => s.taxRegistrationNo === input.taxRegistrationNo)) {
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
      createdAt: new Date().toISOString(),
    };
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'sme.onboarded', entity: 'sme', entityId: sme.id, details: { taxRegistrationNo: sme.taxRegistrationNo } });
    return sme;
  }

  /** Called when the eKYC provider returns a result (webhook in production). */
  setKycStatus(smeId: string, status: Sme['kycStatus'], actor: string): Sme {
    const sme = this.get(smeId);
    sme.kycStatus = status;
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'sme.kyc_updated', entity: 'sme', entityId: sme.id, details: { status } });
    return sme;
  }

  /** Stores the API credentials the SME created for Tadfuq on its ETA taxpayer profile. */
  connectEta(smeId: string, creds: { clientId: string; clientSecret: string }, actor: string): Sme {
    const sme = this.get(smeId);
    sme.etaCredentials = creds;
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'sme.eta_connected', entity: 'sme', entityId: sme.id, details: { clientId: creds.clientId } });
    return sme;
  }

  /** First month on ETA e-invoicing; from the taxpayer profile, or the earliest document we have seen. */
  setEtaOnboardedOn(smeId: string, day: string) {
    const sme = this.get(smeId);
    if (sme.etaOnboardedOn && sme.etaOnboardedOn <= day) return sme;
    sme.etaOnboardedOn = day;
    this.store.smes.put(sme);
    return sme;
  }

  get(smeId: string): Sme {
    const sme = this.store.smes.get(smeId);
    if (!sme) throw notFound('SME');
    return sme;
  }

  /** Public view: never return ETA credentials. */
  static view(sme: Sme) {
    const { etaCredentials, payoutAccount, owners, kycAttempts, ...rest } = sme;
    const acc = payoutAccount && (({ testAmountPiastres, iban, ...a }) => ({ ...a, ibanLast4: iban.slice(-4) }))(payoutAccount);
    return {
      ...rest, etaConnected: Boolean(etaCredentials), payoutAccount: acc,
      owners: owners?.map((o) => ({ ...o, idNumber: `****${o.idNumber.slice(-4)}` })),
      terms: rest.terms && { ...rest.terms, creditLimit: rest.terms.creditLimitPiastres / 100 },
      etaLink: rest.etaLink && { ...rest.etaLink, turnover12m: rest.etaLink.turnover12mPiastres / 100, proposedLimit: rest.etaLink.proposedLimitPiastres / 100 },
    };
  }
}
