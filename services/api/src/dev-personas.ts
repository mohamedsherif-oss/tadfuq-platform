import type { Deps } from './app.js';
import { DEMO } from './fixtures.js';

/**
 * Development and demos only: people to sign in as without Keycloak (AUTH_MODE=dev).
 * Each persona is a real membership row, so the API applies the same roles and checks.
 */
export const PERSONAS = {
  owner: { subject: 'demo-owner', phone: '+201001234567', name: 'Mona Adel (owner)' },
  signatory: { subject: 'demo-signatory', phone: '+201001234568', name: 'Karim Fathy (signatory)' },
  finance: { subject: 'demo-finance-manager', phone: '+201001234569', name: 'Salma Nabil (finance manager)' },
  buyer: { subject: 'demo-buyer-admin', phone: '+201005550101', name: 'Hany Mostafa (Delta Hypermarkets)' },
  banker: { subject: 'demo-banker', phone: '+201005550201', name: 'Rania Said (partner bank)' },
} as const;

export const STAFF_PERSONAS = [
  { subject: 'demo-admin', name: 'Admin', roles: ['admin'] },
  { subject: 'demo-credit', name: 'Credit officer', roles: ['credit'] },
  { subject: 'demo-head-credit', name: 'Head of credit', roles: ['head_of_credit'] },
  { subject: 'demo-finance-1', name: 'Finance 1', roles: ['finance'] },
  { subject: 'demo-finance-2', name: 'Finance 2', roles: ['finance'] },
  { subject: 'demo-operations', name: 'Operations', roles: ['operations'] },
  { subject: 'demo-mlro', name: 'MLRO', roles: ['compliance'] },
  { subject: 'demo-compliance-2', name: 'Compliance officer', roles: ['compliance'] },
];

export async function seedDevPersonas(deps: Deps, smeId: string) {
  const at = new Date().toISOString();
  const users = await deps.store.companyUsers.bySme(smeId);
  for (const [key, role] of [['owner', 'owner'], ['signatory', 'signatory'], ['finance', 'finance_manager']] as const) {
    const p = PERSONAS[key];
    if (!users.some((u) => u.subject === p.subject)) {
      await deps.store.companyUsers.put({ id: deps.store.newId(), smeId, subject: p.subject, phone: p.phone, fullName: p.name, role, status: 'active', createdAt: at, updatedAt: at });
    }
  }
  const buyer = await deps.store.counterparties.byTaxNo(DEMO.buyers.hyper.taxRegistrationNo);
  if (buyer && !(await deps.store.buyerUsers.byCounterparty(buyer.id)).length) {
    await deps.store.buyerUsers.put({ id: deps.store.newId(), counterpartyId: buyer.id, subject: PERSONAS.buyer.subject, phone: PERSONAS.buyer.phone,
      fullName: PERSONAS.buyer.name, role: 'buyer_admin', status: 'active', invitedBy: 'seed', createdAt: at, updatedAt: at });
    if (!buyer.buyerPortalStatus || buyer.buyerPortalStatus === 'not_registered') await deps.store.counterparties.put({ ...buyer, buyerPortalStatus: 'invited' });
  }
  const [bank] = await deps.store.banks.all();
  if (bank && !(await deps.store.bankUsers.byBank(bank.id)).length) {
    await deps.store.bankUsers.put({ id: deps.store.newId(), bankId: bank.id, subject: PERSONAS.banker.subject, phone: PERSONAS.banker.phone,
      fullName: PERSONAS.banker.name, role: 'bank_admin', status: 'active', invitedBy: 'seed', createdAt: at, updatedAt: at });
  }
  return { smeId, buyerId: buyer?.id, bankId: bank?.id };
}
