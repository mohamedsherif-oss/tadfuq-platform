// Central configuration. Credit policy values are placeholders for the
// credit committee to set; they are deliberately kept in one place so that
// every change is reviewable and versioned.

export interface CreditPolicy {
  engineVersion: string;
  minTicketPiastres: number;          // smallest invoice net amount we finance
  minTenorDays: number;               // days left to due date
  maxTenorDays: number;
  maxInvoiceAgeDays: number;          // days since the invoice was issued
  minSellerMonthsOnEta: number;       // seller e-invoicing history required
  costOfFundsBps: number;             // bank-line cost, annual, in basis points
  riskMarginBps: Record<Grade, number>;
  advanceRateBps: Record<Grade, number>;
  buyerLimitPiastres: Record<Grade, number>;
  processingFeeBps: number;
  minProcessingFeePiastres: number;
  offerValidityHours: number;
}

export type Grade = 'A' | 'B' | 'C' | 'D';

export interface PaymentPolicy {
  dualApprovalThresholdPiastres: number; // at or above this, two approvers are needed
}

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  port: number;
  eta: { mode: 'mock' | 'live'; identityBaseUrl: string; apiBaseUrl: string };
  forecastServiceUrl: string;
  credit: CreditPolicy;
  payments: PaymentPolicy;
}

const EGP = 100; // piastres per pound

export const defaultCreditPolicy: CreditPolicy = {
  engineVersion: 'rules-v0.1',
  minTicketPiastres: 10_000 * EGP,
  minTenorDays: 7,
  maxTenorDays: 180,
  maxInvoiceAgeDays: 90,
  minSellerMonthsOnEta: 6,
  costOfFundsBps: 2_400,                        // placeholder: set from the signed bank line
  riskMarginBps: { A: 400, B: 600, C: 900, D: 0 },
  advanceRateBps: { A: 9_000, B: 8_500, C: 7_500, D: 0 },
  buyerLimitPiastres: { A: 5_000_000 * EGP, B: 2_000_000 * EGP, C: 500_000 * EGP, D: 0 },
  processingFeeBps: 50,
  minProcessingFeePiastres: 250 * EGP,
  offerValidityHours: 48,
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const mode = env.ETA_MODE === 'live' ? 'live' : 'mock';
  return {
    env: (env.NODE_ENV as AppConfig['env']) ?? 'development',
    port: Number(env.PORT ?? 3000),
    eta: {
      mode,
      // Pre-production endpoints by default; switch to production only after ETA onboarding.
      identityBaseUrl: env.ETA_IDENTITY_URL ?? 'https://id.preprod.eta.gov.eg',
      apiBaseUrl: env.ETA_API_URL ?? 'https://api.preprod.invoicing.eta.gov.eg',
    },
    forecastServiceUrl: env.FORECAST_URL ?? 'http://localhost:8000',
    credit: defaultCreditPolicy,
    payments: { dualApprovalThresholdPiastres: Number(env.DUAL_APPROVAL_EGP ?? 100_000) * EGP },
  };
}
