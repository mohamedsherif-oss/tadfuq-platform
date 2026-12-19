import { makeEgyptianIban } from '../lib/iban.js';
import { DEV_ONLY_KEY } from '../lib/secrets.js';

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
  /** Late-payment interest per month (decided 15 Dec 2026, subject to counsel). Charged from step 6. */
  lateInterestMonthlyBps: number;
  /**
   * Collection route 1 (buyer registered, pays Tadfuq): advance + uplift, capped; lower margin; grade D allowed.
   * The D advance rate and the margin discount are open decisions: placeholders below.
   */
  buyerDirect: { advanceUpliftBps: number; maxAdvanceBps: number; marginDiscountBps: number; gradeDAdvanceBps: number; gradeDMarginBps: number };
  /** Company credit reviews (step 5). */
  review: CreditReviewPolicy;
  /** Tadfuq's own funding and concentration rules (step 8). */
  funding: { equityPiastres: number; maxLeverage: number };
  concentration: { maxBuyerGroupPiastres: number; maxSectorShareBps: number; maxSingleBuyerShareBps: number; shareLimitsFromPiastres: number };
  /** Factoring operations (step 6). */
  operations: { defaultDaysPastDue: number; dilutionRepayBusinessDays: number; insurancePremiumBps: number; agreementVersion: string;
    /** Route 1: days the buyer has to confirm an invoice before the offer expires. */
    buyerConfirmationDays: number; buyerTermsVersion: string };
}

export interface CreditReviewPolicy {
  validityDays: number;               // a facility is reviewed every 12 months
  noticeDays: number;                 // the owner is told this many days before
  bureauMaxAgeDays: number;           // reuse a bureau report younger than this
  maxWorstDaysPastDue: number;        // hard stop above this
  maxReturnedCheques12m: number;      // hard stop at or above this (bureau or bank)
  minBankInflowCoverageBps: number;   // flag when bank inflows are below this share of ETA turnover
  minStatementMonths: number;         // statements should cover this many months
}

export type Grade = 'A' | 'B' | 'C' | 'D';

/** Onboarding rules (system manual, section 2). Placeholders until the credit committee confirms them. */
export interface OnboardingPolicy {
  minTurnover12mPiastres: number;     // at least EGP 5m a year on the ETA
  minMonthsHistory: number;           // at least 6 months of e-invoicing
  limitShareBps: number;              // proposed limit = 25% of 12-month turnover
  limitRoundingPiastres: number;      // rounded down to EGP 50,000
  maxLimitPiastres: number;           // cap on any proposed limit
  commercialRegisterMaxAgeDays: number;
  maxDocumentBytes: number;
  identityAttemptsPer24h: number;
  payoutVerificationAttempts: number;
  payoutVerificationValidDays: number;
}

export const defaultOnboardingPolicy: OnboardingPolicy = {
  minTurnover12mPiastres: 5_000_000 * 100,
  minMonthsHistory: 6,
  limitShareBps: 2_500,
  limitRoundingPiastres: 50_000 * 100,
  maxLimitPiastres: 50_000_000 * 100,             // placeholder
  commercialRegisterMaxAgeDays: 90,
  maxDocumentBytes: 5 * 1024 * 1024,
  identityAttemptsPer24h: 3,
  payoutVerificationAttempts: 5,
  payoutVerificationValidDays: 7,
};

export interface PaymentPolicy {
  dualApprovalThresholdPiastres: number; // at or above this, two approvers are needed
  /** How far ahead a payment can be scheduled. */
  maxScheduleDays: number;
  /** Largest daily limit an SME can put in its debit mandate. */
  maxMandateDailyPiastres: number;
  /** Supplier finance (reverse factoring) is a Release 3 product: off until it runs on funding lines and the ledger. */
  supplierFinanceEnabled: boolean;
  mandateVersion: string;
}

/** Chart of accounts in Odoo (codes are placeholders for the finance manager and auditor to confirm). */
export const ACCOUNTS = {
  collectionBank: { code: '110100', name: 'Collection account (bank)', nameAr: 'حساب التحصيل (بنك)' },
  operatingBank: { code: '110200', name: 'Operating and disbursement account (bank)', nameAr: 'حساب التشغيل والصرف (بنك)' },
  receivables: { code: '120100', name: 'Factoring receivables (advances)', nameAr: 'مدينو التخصيم (تمويلات)' },
  lateInterestReceivable: { code: '120200', name: 'Late interest receivable', nameAr: 'فوائد تأخير مستحقة' },
  borrowings: { code: '210100', name: 'Bank borrowings: funding lines', nameAr: 'قروض بنكية: خطوط التمويل' },
  unearnedDiscount: { code: '220100', name: 'Unearned discount income', nameAr: 'إيرادات خصم مؤجلة' },
  rebatesPayable: { code: '220200', name: 'Rebates payable to SMEs', nameAr: 'مبالغ مستحقة الرد للعملاء' },
  suspense: { code: '220300', name: 'Unidentified receipts (suspense)', nameAr: 'متحصلات غير محددة (حساب معلق)' },
  insurancePayable: { code: '220400', name: 'Credit insurance premiums payable', nameAr: 'أقساط تأمين ائتمان مستحقة' },
  vatOutput: { code: '220500', name: 'VAT output on fees', nameAr: 'ضريبة القيمة المضافة على الرسوم' },
  discountIncome: { code: '410100', name: 'Discount income', nameAr: 'إيرادات الخصم' },
  feeIncome: { code: '410200', name: 'Service fee income', nameAr: 'إيرادات رسوم الخدمة' },
  lateInterestIncome: { code: '410300', name: 'Late interest income', nameAr: 'إيرادات فوائد التأخير' },
  recoveries: { code: '410400', name: 'Recoveries on written-off advances', nameAr: 'متحصلات من ديون معدومة' },
  creditLosses: { code: '510100', name: 'Credit losses', nameAr: 'خسائر ائتمانية' },
  insuranceExpense: { code: '510200', name: 'Credit insurance premiums', nameAr: 'أقساط تأمين الائتمان' },
} as const;
export type AccountKey = keyof typeof ACCOUNTS;

export interface AccountingPolicy {
  journalCode: string;
  salesJournalCode: string;
  /** VAT on Tadfuq's service fee, in basis points. 0 until counsel/tax advisor confirms (fee taken as VAT-inclusive when set). */
  feeTaxBps: number;
  /** Fee invoices are raised once the advance is paid out. */
  feeInvoices: boolean;
}

export interface CompliancePolicy {
  aml: {
    policyVersion: string;
    highRiskSectors: string[];
    reviewYears: { low: number; medium: number; high: number };
    largeUnidentifiedPiastres: number;
    overpaymentMinPiastres: number;
    overpaymentShareBps: number;
    quickRepaymentDays: number;
    repeatedUnidentifiedCount: number;
    repeatedWindowDays: number;
  };
  /** Complaint handling times (placeholders until counsel confirms the FRA consumer-protection rules). */
  complaints: { resolveBusinessDays: number; reopenDays: number };
  privacy: { requestDays: number; breachNotifyHours: number; retentionYears: number; privacyNoticeVersion: string };
}

export interface CashflowPolicy {
  /** Gaps at least this likely trigger an alert. */
  alertMinProbability: number;
  /** A balance older than this is flagged as stale on the forecast. */
  staleBalanceDays: number;
}

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  port: number;
  store: 'memory' | 'postgres';
  databaseUrl?: string;
  migrateOnStart: boolean;
  /** base64 32-byte key for field encryption (ETA credentials). */
  fieldKey: string;
  redisUrl?: string;
  auth: AuthConfig;
  eta: { mode: 'mock' | 'simulated' | 'live'; identityBaseUrl: string; apiBaseUrl: string };
  /** Pilot: real applicants, simulated outside services; what they would deliver is shown to the user. Never in production. */
  pilot: { showSimulated: boolean };
  /** Off until the FRA factoring licence: companies can apply and get a limit, but no offers are made. */
  financingEnabled: boolean;
  forecastServiceUrl: string;
  credit: CreditPolicy;
  payments: PaymentPolicy;
  cashflow: CashflowPolicy;
  accounting: AccountingPolicy;
  compliance: CompliancePolicy;
  onboarding: OnboardingPolicy;
  /** Tadfuq's collection account: where buyers and SMEs pay. */
  collectionAccount: { bank: string; iban: string; name: string };
  /** Where KYC documents are kept (encrypted). Unset = in memory (tests). */
  documentDir?: string;
}

const EGP = 100; // piastres per pound

export const defaultCreditPolicy: CreditPolicy = {
  engineVersion: 'rules-v0.2',
  minTicketPiastres: 10_000 * EGP,
  minTenorDays: 15,                             // decided 15 Dec 2026: any day from 15 to 120
  maxTenorDays: 120,
  maxInvoiceAgeDays: 90,
  minSellerMonthsOnEta: 6,
  costOfFundsBps: 2_400,                        // placeholder: set from the signed bank line
  riskMarginBps: { A: 400, B: 600, C: 900, D: 0 },
  advanceRateBps: { A: 9_000, B: 8_500, C: 7_500, D: 0 },
  buyerLimitPiastres: { A: 5_000_000 * EGP, B: 2_000_000 * EGP, C: 500_000 * EGP, D: 0 },
  processingFeeBps: 50,
  minProcessingFeePiastres: 250 * EGP,
  offerValidityHours: 48,
  lateInterestMonthlyBps: 300,
  buyerDirect: { advanceUpliftBps: 1_000, maxAdvanceBps: 9_500, marginDiscountBps: 100, gradeDAdvanceBps: 6_500, gradeDMarginBps: 1_200 },
  funding: { equityPiastres: 100_000_000 * EGP, maxLeverage: 9 },          // EGP 100m paid-up; FRA cap 9x
  concentration: { maxBuyerGroupPiastres: 10_000_000 * EGP, maxSectorShareBps: 4_000, maxSingleBuyerShareBps: 2_000, shareLimitsFromPiastres: 20_000_000 * EGP },
  operations: { defaultDaysPastDue: 90, dilutionRepayBusinessDays: 5, insurancePremiumBps: 30, agreementVersion: 'assignment-v1', buyerConfirmationDays: 5, buyerTermsVersion: 'buyer-terms-v1' },
  review: {
    validityDays: 365,
    noticeDays: 30,
    bureauMaxAgeDays: 90,
    maxWorstDaysPastDue: 90,
    maxReturnedCheques12m: 3,
    minBankInflowCoverageBps: 4_000,
    minStatementMonths: 6,
  },
};

export interface AuthConfig {
  /**
   * keycloak: bearer tokens from Keycloak, checked against its JWKS.
   * dev: the x-actor / x-roles headers are trusted (development and tests only; refused in production).
   */
  mode: 'keycloak' | 'dev';
  keycloakUrl: string;              // e.g. http://keycloak:8080
  customerRealm: string;
  staffRealm: string;
  audience: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const mode = env.ETA_MODE === 'live' ? 'live' : env.ETA_MODE === 'simulated' ? 'simulated' : 'mock';
  const appEnv = (env.NODE_ENV as AppConfig['env']) ?? 'development';
  const cfg: AppConfig = {
    env: appEnv,
    port: Number(env.PORT ?? 3000),
    store: env.STORE === 'postgres' || (env.STORE === undefined && env.DATABASE_URL) ? 'postgres' : 'memory',
    databaseUrl: env.DATABASE_URL,
    migrateOnStart: env.MIGRATE_ON_START !== 'false',
    fieldKey: env.FIELD_ENCRYPTION_KEY ?? DEV_ONLY_KEY,
    redisUrl: env.REDIS_URL,
    auth: {
      mode: env.AUTH_MODE === 'keycloak' ? 'keycloak' : 'dev',
      keycloakUrl: env.KEYCLOAK_URL ?? 'http://localhost:8080',
      customerRealm: env.KEYCLOAK_CUSTOMER_REALM ?? 'tadfuq-customers',
      staffRealm: env.KEYCLOAK_STAFF_REALM ?? 'tadfuq-staff',
      audience: env.KEYCLOAK_AUDIENCE ?? 'tadfuq-api',
    },
    eta: {
      mode,
      // Pre-production endpoints by default; switch to production only after ETA onboarding.
      identityBaseUrl: env.ETA_IDENTITY_URL ?? 'https://id.preprod.eta.gov.eg',
      apiBaseUrl: env.ETA_API_URL ?? 'https://api.preprod.invoicing.eta.gov.eg',
    },
    pilot: { showSimulated: env.SHOW_SIMULATED === 'true' },
    financingEnabled: env.FINANCING_ENABLED !== 'false',
    forecastServiceUrl: env.FORECAST_URL ?? 'http://localhost:8000',
    credit: defaultCreditPolicy,
    payments: {
      dualApprovalThresholdPiastres: Number(env.DUAL_APPROVAL_EGP ?? 100_000) * EGP,
      maxScheduleDays: 90,
      maxMandateDailyPiastres: Number(env.MAX_MANDATE_DAILY_EGP ?? 10_000_000) * EGP,
      supplierFinanceEnabled: env.SUPPLIER_FINANCE_ENABLED === 'true',
      mandateVersion: 'debit-mandate-v1',
    },
    cashflow: { alertMinProbability: 0.5, staleBalanceDays: 7 },
    compliance: {
      aml: {
        policyVersion: 'aml-v0.1',
        highRiskSectors: ['real estate', 'precious metals', 'jewellery', 'money exchange', 'construction', 'used cars'],
        reviewYears: { low: 3, medium: 2, high: 1 },
        largeUnidentifiedPiastres: 1_000_000 * EGP,
        overpaymentMinPiastres: 50_000 * EGP,
        overpaymentShareBps: 1_000,
        quickRepaymentDays: 7,
        repeatedUnidentifiedCount: 3,
        repeatedWindowDays: 30,
      },
      complaints: { resolveBusinessDays: 15, reopenDays: 30 },
      privacy: { requestDays: 30, breachNotifyHours: 72, retentionYears: 5, privacyNoticeVersion: 'privacy-v1' },
    },
    accounting: {
      journalCode: env.ODOO_JOURNAL ?? 'TQF', salesJournalCode: env.ODOO_SALES_JOURNAL ?? 'INV',
      feeTaxBps: Number(env.FEE_VAT_BPS ?? 0), feeInvoices: env.FEE_INVOICES !== 'false',
    },
    onboarding: defaultOnboardingPolicy,
    documentDir: env.DOCUMENT_DIR,
    collectionAccount: {
      bank: env.COLLECTION_BANK ?? 'Partner bank (demo)',
      iban: env.COLLECTION_IBAN ?? makeEgyptianIban('0099000100000000000000001'),
      name: env.COLLECTION_ACCOUNT_NAME ?? 'Tadfuq collection account',
    },
  };
  if (appEnv === 'production') {
    if (cfg.auth.mode !== 'keycloak') throw new Error('Production requires AUTH_MODE=keycloak');
    if (cfg.fieldKey === DEV_ONLY_KEY) throw new Error('Production requires FIELD_ENCRYPTION_KEY');
    if (cfg.store !== 'postgres') throw new Error('Production requires DATABASE_URL (PostgreSQL)');
    if (!cfg.redisUrl) throw new Error('Production requires REDIS_URL');
    if (!cfg.documentDir) throw new Error('Production requires DOCUMENT_DIR (or the object-storage adapter)');
    if (cfg.pilot.showSimulated) throw new Error('SHOW_SIMULATED is for pilots, never production');
    if (cfg.eta.mode !== 'live') throw new Error('Production requires ETA_MODE=live');
  }
  return cfg;
}
