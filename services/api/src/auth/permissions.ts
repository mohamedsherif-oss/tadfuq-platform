/**
 * Roles and permissions. Keycloak holds the users and their roles; the API
 * decides what each role may do. The same table drives the back-office
 * screens (hide what a role can't do) and the server checks (refuse it).
 */

export const STAFF_ROLES = [
  'admin', 'head_of_credit', 'credit', 'finance', 'operations', 'compliance', 'readonly', 'advisory',
] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/** Roles inside a customer company. The owner invites the other users. */
export const CUSTOMER_ROLES = ['owner', 'signatory', 'finance_manager', 'viewer'] as const;
export type CustomerRole = (typeof CUSTOMER_ROLES)[number];

export type Role = StaffRole | CustomerRole;

const ALL_STAFF: StaffRole[] = [...STAFF_ROLES];
const FIN_STAFF: StaffRole[] = ['admin', 'head_of_credit', 'credit', 'finance', 'operations', 'compliance', 'readonly'];

export const PERMISSIONS = {
  // Companies and onboarding
  'company.read': { staff: ALL_STAFF, customer: ['owner', 'signatory', 'finance_manager', 'viewer'] },
  'company.onboard': { staff: ['admin', 'operations'], customer: ['owner'] },
  'company.manage_users': { staff: ['admin', 'operations'], customer: ['owner'] },
  'kyc.decide': { staff: ['admin', 'credit', 'head_of_credit'], customer: [] },
  // Onboarding (step 4)
  'applications.read': { staff: ALL_STAFF, customer: [] },
  'onboarding.edit': { staff: [], customer: ['owner', 'finance_manager'] },
  'onboarding.submit': { staff: [], customer: ['owner'] },
  'identity.verify': { staff: [], customer: ['owner', 'signatory'] },
  'documents.read': { staff: ['admin', 'credit', 'head_of_credit', 'compliance', 'operations'], customer: ['owner', 'signatory', 'finance_manager'] },
  'payout_account.confirm': { staff: [], customer: ['owner', 'signatory', 'finance_manager'] },
  'payout_verification.restart': { staff: ['admin', 'credit', 'head_of_credit'], customer: [] },
  // Credit: an officer proposes, the head of credit approves (two people, always)
  'credit.propose': { staff: ['admin', 'credit', 'head_of_credit'], customer: [] },
  'credit.approve': { staff: ['admin', 'head_of_credit'], customer: [] },
  'credit.read': { staff: FIN_STAFF, customer: [] },
  'payout_account.propose': { staff: ['admin', 'credit', 'head_of_credit'], customer: [] },
  'payout_account.approve': { staff: ['admin', 'head_of_credit'], customer: [] },
  // Invoices and financing
  'invoices.read': { staff: FIN_STAFF, customer: ['owner', 'signatory', 'finance_manager', 'viewer'] },
  'invoices.sync': { staff: ['admin', 'operations'], customer: ['owner', 'signatory', 'finance_manager'] },
  'financing.quote': { staff: ['admin', 'credit', 'head_of_credit'], customer: ['owner', 'signatory', 'finance_manager'] },
  'financing.sign': { staff: [], customer: ['owner', 'signatory'] },
  'financing.read': { staff: FIN_STAFF, customer: ['owner', 'signatory', 'finance_manager', 'viewer'] },
  'repayment.record': { staff: ['admin', 'finance'], customer: [] },
  // Factoring operations (step 6)
  'advances.read': { staff: FIN_STAFF, customer: [] },
  'payouts.prepare': { staff: ['admin', 'finance'], customer: [] },
  'payouts.approve': { staff: ['admin', 'finance', 'head_of_credit'], customer: [] },
  'collections.import': { staff: ['admin', 'finance', 'operations'], customer: [] },
  'collections.match': { staff: ['admin', 'finance', 'operations'], customer: [] },
  'collections.approve': { staff: ['admin', 'finance'], customer: [] },
  'writeoff.propose': { staff: ['admin', 'credit', 'head_of_credit', 'finance'], customer: [] },
  'writeoff.approve': { staff: ['admin', 'head_of_credit'], customer: [] },
  // Buyer Portal and notices (step 7)
  'buyers.invite': { staff: ['admin', 'operations', 'credit'], customer: ['owner', 'finance_manager'] },
  'buyers.verify': { staff: ['admin', 'operations', 'credit', 'head_of_credit'], customer: [] },
  'notices.manage': { staff: ['admin', 'operations', 'finance'], customer: [] },
  // Funding (step 8)
  'funding.read': { staff: FIN_STAFF, customer: [] },
  'funding.manage': { staff: ['admin', 'finance'], customer: [] },
  'funding.approve': { staff: ['admin', 'finance', 'head_of_credit'], customer: [] },
  // Supplier payments
  'suppliers.manage': { staff: [], customer: ['owner', 'finance_manager'] },
  'supplier_payments.create': { staff: [], customer: ['owner', 'signatory', 'finance_manager'] },
  'supplier_payments.approve': { staff: [], customer: ['owner', 'signatory'] },
  'supplier_payments.read': { staff: ['admin', 'operations', 'compliance'], customer: ['owner', 'signatory', 'finance_manager', 'viewer'] },
  'payments.mandate': { staff: [], customer: ['owner', 'signatory'] },
  'cashflow.manage': { staff: [], customer: ['owner', 'finance_manager'] },
  'aml.review': { staff: ['admin', 'compliance'], customer: [] },
  'aml.approve': { staff: ['admin', 'compliance'], customer: [] },
  // Compliance (step 11)
  'aml.alerts': { staff: ['admin', 'compliance', 'operations'], customer: [] },
  'complaints.create': { staff: [], customer: ['owner', 'signatory', 'finance_manager', 'viewer'] },
  'complaints.read': { staff: ALL_STAFF, customer: ['owner', 'signatory', 'finance_manager', 'viewer'] },
  'complaints.handle': { staff: ['admin', 'compliance', 'operations'], customer: [] },
  'reports.manage': { staff: ['admin', 'compliance'], customer: [] },
  'reports.approve': { staff: ['admin', 'compliance'], customer: [] },
  'privacy.manage': { staff: ['admin', 'compliance'], customer: [] },
  'privacy.approve': { staff: ['admin', 'compliance'], customer: [] },
  'outsourcing.read': { staff: FIN_STAFF, customer: [] },
  'outsourcing.manage': { staff: ['admin', 'compliance'], customer: [] },
  'outsourcing.approve': { staff: ['admin', 'compliance'], customer: [] },
  'cashflow.read': { staff: ['admin', 'credit', 'head_of_credit'], customer: ['owner', 'signatory', 'finance_manager', 'viewer'] },
  // Accounting (step 10)
  'accounting.read': { staff: ['admin', 'finance', 'readonly', 'compliance', 'head_of_credit'], customer: [] },
  'accounting.manage': { staff: ['admin', 'finance'], customer: [] },
  // Control functions
  'approvals.read': { staff: FIN_STAFF, customer: [] },
  'audit.read': { staff: ['admin', 'compliance', 'readonly', 'finance', 'head_of_credit'], customer: [] },
  'sign_ins.read_any': { staff: ['admin', 'compliance', 'operations'], customer: [] },
  'settings.propose': { staff: ['admin'], customer: [] },
  'settings.approve': { staff: ['admin'], customer: [] },
  'staff.propose': { staff: ['admin'], customer: [] },
  'staff.approve': { staff: ['admin'], customer: [] },
} as const satisfies Record<string, { staff: readonly StaffRole[]; customer: readonly CustomerRole[] }>;

export type Permission = keyof typeof PERMISSIONS;

export function can(roles: readonly string[], permission: Permission, realm: 'staff' | 'customers'): boolean {
  const allowed: readonly string[] = realm === 'staff' ? PERMISSIONS[permission].staff : PERMISSIONS[permission].customer;
  return roles.some((r) => allowed.includes(r));
}

/** Buyer Portal roles, per buyer company. */
export const BUYER_ROLES = ['buyer_admin', 'buyer_approver', 'buyer_viewer'] as const;

export const BUYER_PERMISSIONS = {
  'buyer.read': ['buyer_admin', 'buyer_approver', 'buyer_viewer'],
  'buyer.confirm': ['buyer_admin', 'buyer_approver'],
  'buyer.sign_terms': ['buyer_admin'],
  'buyer.manage_users': ['buyer_admin'],
} as const satisfies Record<string, readonly (typeof BUYER_ROLES)[number][]>;

export type BuyerPermission = keyof typeof BUYER_PERMISSIONS;

/** Partner Bank Portal roles, per bank. */
export const BANK_PERMISSIONS = {
  'bank.read': ['bank_admin', 'bank_viewer'],
  'bank.hold': ['bank_admin'],
} as const satisfies Record<string, readonly ('bank_admin' | 'bank_viewer')[]>;

export type BankPermission = keyof typeof BANK_PERMISSIONS;
