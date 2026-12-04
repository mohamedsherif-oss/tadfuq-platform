// Demo controls. Registered only in demo mode (mock adapters, never production).
// They stand in for staff steps that arrive with the back office (stage 2):
// the credit decision, the payout, a bank repayment and an ETA credit note.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MockEtaClient } from '../adapters/eta.js';
import type { MockSmsProvider } from '../adapters/sms.js';
import { addDays } from '../lib/dates.js';
import { AppError, notFound } from '../lib/errors.js';
import { toEgp, toPiastres } from '../lib/money.js';
import { balancesAt } from '../modules/financing/balances.js';
import { DEMO_PERSONAS } from '../seed.js';
import type { Ctx } from './context.js';

export function registerDemoRoutes(app: FastifyInstance, c: Ctx) {
  const { deps } = c;
  const { access, applications, advances, invoices } = c.services;

  app.get('/demo/personas', async () => DEMO_PERSONAS.map((p) => ({ ...p, exists: Boolean(deps.store.users.byMobile(p.mobileE164)) })));

  /** Signs a persona straight in, skipping the second step, for presenters. */
  app.post('/demo/sign-in', async (req) => {
    const { mobile } = z.object({ mobile: z.string() }).parse(req.body);
    const user = deps.store.users.byMobile(mobile);
    if (!user || !user.passwordHash) throw new AppError(404, 'not_found', 'No demo user with a password for this number');
    const r = access.login(mobile, DEMO_PERSONAS.find((p) => p.mobileE164 === mobile)?.password ?? '', c.client(req));
    await access.startSecondStep(r.challengeId, 'sms_location');
    const v = await access.verifySecondStep(r.challengeId, { code: deps.fixedOtp!, location: { lat: 30.044, lng: 31.236 } }, c.client(req));
    return { token: v.token };
  });

  /** The SMS and emails sent to a number or address, newest first (sign-in codes included, demo only). */
  app.get('/demo/inbox', async (req) => {
    const { to } = z.object({ to: z.string() }).parse(req.query);
    const sent = (deps.sms as MockSmsProvider).sent ?? [];
    return sent.filter((m) => m.to === to || m.to === to.toLowerCase()).slice(-30).reverse();
  });

  /** What the bank statement shows for the test transfer. */
  app.get('/demo/test-transfer', async (req) => {
    const { sme } = c.company(req);
    const a = sme.payoutAccount;
    if (!a) throw notFound('Payout account');
    return { ref: a.testRef, amount: (a.testAmountPiastres / 100).toFixed(2), status: a.status };
  });

  app.post('/demo/decide', async (req) => {
    const { sme } = c.company(req);
    const b = z.object({ outcome: z.enum(['approved', 'declined']), model: z.enum(['advance', 'factoring']).default('advance'), note: z.string().optional() }).parse(req.body);
    return applications.decide(sme.id, { outcome: b.outcome, note: b.note ?? (b.outcome === 'declined' ? 'We need 6 more months of e-invoicing history with your main buyers.' : undefined), terms: { model: b.model } }, 'demo:credit-officer');
  });

  /** Prepared by Operations, approved by Finance: two different (demo) people. */
  app.post('/demo/advances/:id/payout', async (req) => {
    const { sme } = c.company(req);
    const a = advances.get((req.params as { id: string }).id);
    if (a.smeId !== sme.id) throw notFound('Advance');
    if (!a.payout) advances.preparePayout(a, 'demo:operations');
    return advances.view(await advances.approvePayout(advances.get(a.id), 'demo:finance', `BNK-${Date.now().toString().slice(-8)}`));
  });

  /** A bank transfer from the client (or, for the factoring model, the buyer) arrives. */
  app.post('/demo/advances/:id/repayment', async (req) => {
    const { sme } = c.company(req);
    const a = advances.get((req.params as { id: string }).id);
    if (a.smeId !== sme.id) throw notFound('Advance');
    const b = z.object({ amount: z.number().positive().optional() }).parse(req.body ?? {});
    const amount = b.amount ? toPiastres(b.amount) : balancesAt(a, deps.today()).settleToday;
    return advances.view(await advances.recordPayment(a, { amountPiastres: amount, date: deps.today(), bankRef: `STMT-${Date.now().toString().slice(-6)}` }, 'demo:finance'));
  });

  /** The client issues a credit note on the ETA against a financed invoice; the next sync records the dilution. */
  app.post('/demo/invoices/:id/credit-note', async (req) => {
    const { sme } = c.company(req);
    const inv = deps.store.invoices.get((req.params as { id: string }).id);
    if (!inv || inv.smeId !== sme.id) throw notFound('Invoice');
    const { amount } = z.object({ amount: z.number().positive() }).parse(req.body);
    if (!(deps.eta instanceof MockEtaClient)) throw new AppError(409, 'no_mock', 'Mock ETA only');
    const buyer = deps.store.counterparties.get(inv.counterpartyId)!;
    const today = deps.today();
    deps.eta.addDocuments([{ uuid: `${inv.etaUuid}-cn-${Date.now()}`, internalId: `CN-${inv.internalId}`, typeName: 'C', status: 'Valid', issuerId: sme.taxRegistrationNo, issuerName: sme.legalName,
      receiverId: buyer.taxRegistrationNo, receiverName: buyer.legalName, dateTimeIssued: `${today}T12:00:00Z`, total: amount, referencesUuid: inv.etaUuid }]);
    await invoices.syncFromEta(sme, { from: addDays(today, -400), to: today }, 'system:eta-sync');
    const d = await advances.detectDilutions(sme, 'system:eta-sync');
    return { dilutions: d.map((x) => ({ ...x, amount: toEgp(x.amountPiastres) })) };
  });

  app.post('/demo/refresh', async () => { await advances.refresh(); return { ok: true }; });
}
