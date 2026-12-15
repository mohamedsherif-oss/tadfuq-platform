import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { MockPaymentProvider } from '../src/adapters/payments.js';
import { byInternalId, cust, payOutBatch, setup, signOffer, staff } from './helpers.js';

const FIN1 = staff('finance1@tadfuq.test', 'finance');
const FIN2 = staff('finance2@tadfuq.test', 'finance');
const BANKER = (extra: Record<string, string> = {}) => ({
  'content-type': 'application/json', 'x-actor': 'kc-banker', 'x-realm': 'customers', 'x-phone': '+201005550000', ...extra,
});

const lineSpec = (bankId: string, over: Record<string, unknown> = {}) => ({
  bankId, name: 'Revolving receivables line', limit: 20_000_000, costBps: 2_300, advanceRateBps: 9_000, startsOn: '2026-11-01', maturesOn: '2028-10-31',
  eligibility: { grades: ['A', 'B', 'C'], maxTenorDays: 120, maxDaysPastDue: 30, excludedSectors: [], routes: ['buyer_direct', 'notified', 'undisclosed'] },
  covenants: { maxPar30Bps: 500, maxSingleBuyerShareBps: 2_500, maxLeverage: 8, shareTestsFromPiastres: 0 },
  ...over,
});

/** A fresh demo with only the line(s) a test sets up (the seeded demo line is closed). */
async function withoutDemoLine() {
  const ctx = await setup();
  for (const l of await ctx.deps.store.fundingLines.all()) await ctx.deps.store.fundingLines.put({ ...l, status: 'closed' });
  const bank = (await ctx.app.inject({ method: 'POST', url: '/funding/banks', headers: FIN1, payload: { name: 'Bank of the Nile', code: 'BON' } })).json();
  return { ...ctx, bank };
}

async function approveLine(app: Awaited<ReturnType<typeof setup>>["app"], payload: Record<string, unknown>, url = '/funding/lines', method: 'POST' | 'PUT' = 'POST') {
  const prop = await app.inject({ method, url, headers: FIN1, payload });
  expect(prop.statusCode).toBe(202);
  const same = await app.inject({ method: 'POST', url: `/approvals/${prop.json().id}/decide`, headers: FIN1, payload: { decision: 'approve' } });
  expect(same.json().error).toBe('four_eyes');
  const ok = await app.inject({ method: 'POST', url: `/approvals/${prop.json().id}/decide`, headers: staff('hoc@tadfuq.test', 'head_of_credit'), payload: { decision: 'approve' } });
  expect(ok.statusCode).toBe(200);
}

async function offerAndSign(ctx: Awaited<ReturnType<typeof setup>>, internalId = 'INV-2026-101') {
  const { app, deps, smeId } = ctx;
  const inv = await byInternalId(deps, smeId, internalId);
  const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } });
  return { inv, res, offer: res.json().offer };
}

describe('funding lines', () => {
  it('needs a second person to open a line, then funds payouts from it and shows its metrics', async () => {
    const ctx = await withoutDemoLine();
    const { app, deps, smeId, bank } = ctx;
    await approveLine(app, lineSpec(bank.id));
    const [line] = (await deps.store.fundingLines.all()).filter((l) => l.status === 'active');
    expect(line.limitPiastres).toBe(20_000_000 * 100);

    const { offer } = await offerAndSign(ctx);
    expect((await signOffer(app, deps, smeId, offer.id)).statusCode).toBe(200);
    await payOutBatch(app);
    const req = (await deps.store.factoring.get(offer.id))!;
    expect(req.fundingLineId).toBe(line.id);
    expect((deps.payments as MockPaymentProvider).submitted[0].debit).toEqual({ kind: 'tadfuq_credit_line', lineId: line.id });

    const lines = (await app.inject({ method: 'GET', url: '/funding/lines', headers: staff('cfo@tadfuq.test', 'finance') })).json();
    const m = lines.find((l: { id: string }) => l.id === line.id).metrics;
    expect(m.drawnPiastres).toBeGreaterThan(0);
    expect(m.drawnPiastres).toBeLessThanOrEqual(offer.advancePiastres);
    expect(m.eligibleReceivablesPiastres).toBe(430_000 * 100);                                  // INV-2026-101 net of credit notes
    expect(m.borrowingBasePiastres).toBe(430_000 * 100 * 0.9);
    expect(m.availablePiastres).toBe(Math.min(line.limitPiastres, m.borrowingBasePiastres) - m.drawnPiastres);
    expect(m.advances).toBe(1);

    const report = (await app.inject({ method: 'GET', url: '/funding/portfolio', headers: FIN1 })).json();
    expect(report.outstandingPiastres).toBe(offer.advancePiastres);
    expect(report.byBuyerGroup[0].shareBps).toBe(10_000);
  });

  it('draws only the borrowing base and funds the rest from Tadfuq\'s own money', async () => {
    const ctx = await withoutDemoLine();
    await approveLine(ctx.app, lineSpec(ctx.bank.id, { advanceRateBps: 8_000 }));
    const { offer } = await offerAndSign(ctx);
    await signOffer(ctx.app, ctx.deps, ctx.smeId, offer.id);
    await payOutBatch(ctx.app);
    const req = (await ctx.deps.store.factoring.get(offer.id))!;
    // Advance is 75–90% of the invoice; the bank funds 80% of the invoice at most.
    expect(req.fundingShareBps).toBeLessThanOrEqual(10_000);
    expect(req.fundingShareBps).toBeGreaterThanOrEqual(5_000);
  });

  it('leaves an advance unfunded when no line can take it, and stops offers with no funding', async () => {
    const ctx = await withoutDemoLine();
    const { app, deps, smeId } = ctx;
    // No active line at all: offers explain there is no funding.
    const none = await offerAndSign(ctx);
    expect(JSON.stringify(none.res.json())).toContain('no funding available');

    await approveLine(app, lineSpec(ctx.bank.id));
    const { offer } = await offerAndSign(ctx);
    expect(offer).toBeDefined();
    await signOffer(app, deps, smeId, offer.id);
    // The line becomes too small before payout.
    const [line] = (await deps.store.fundingLines.all()).filter((l) => l.status === 'active');
    await deps.store.fundingLines.put({ ...line, limitPiastres: 1_000 * 100 });
    const prep = await app.inject({ method: 'POST', url: '/payout-batches', headers: { ...FIN1, 'idempotency-key': randomUUID() } });
    expect(prep.statusCode).toBe(409);
    expect(prep.json().message).toContain('no headroom');
    expect((await deps.store.factoring.get(offer.id))!.status).toBe('accepted');
  });

  it('respects eligibility: grades and excluded sectors', async () => {
    const ctx = await withoutDemoLine();
    const { app, deps, smeId } = ctx;
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    await app.inject({ method: 'PUT', url: `/buyers/${inv.counterpartyId}/classification`, headers: FIN1, payload: { sector: 'construction', groupName: 'Delta Group' } });
    await approveLine(app, lineSpec(ctx.bank.id, { eligibility: { grades: ['A', 'B', 'C', 'D'], maxTenorDays: 120, maxDaysPastDue: 30, excludedSectors: ['construction'], routes: ['undisclosed', 'notified', 'buyer_direct'] } }));
    const { offer } = await offerAndSign(ctx);
    await signOffer(app, deps, smeId, offer.id);
    const prep = await app.inject({ method: 'POST', url: '/payout-batches', headers: { ...FIN1, 'idempotency-key': randomUUID() } });
    expect(prep.statusCode).toBe(409);
    expect(prep.json().message).toContain('not eligible');
  });
});

describe('concentration limits', () => {
  it('refuses an offer that would take a buyer group above the group limit', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    await app.inject({ method: 'PUT', url: `/buyers/${inv.counterpartyId}/classification`, headers: FIN1, payload: { groupName: 'Delta Group' } });
    deps.config.credit.concentration.maxBuyerGroupPiastres = 100_000 * 100;   // EGP 100k: below this advance
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } });
    expect(JSON.stringify(res.json())).toContain('Delta Group group');
  });

  it('refuses an offer that would take a sector above its share once the portfolio is large enough', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    const inv = await byInternalId(deps, smeId, 'INV-2026-101');
    await app.inject({ method: 'PUT', url: `/buyers/${inv.counterpartyId}/classification`, headers: FIN1, payload: { sector: 'food retail' } });
    deps.config.credit.concentration.shareLimitsFromPiastres = 0;           // share tests apply from the first pound
    const res = await app.inject({ method: 'POST', url: `/smes/${smeId}/factoring/offers`, headers: cust(smeId), payload: { invoiceIds: [inv.id] } });
    expect(JSON.stringify(res.json())).toContain('food retail sector');
  });

  it('stops payouts at the leverage cap', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    const { offer } = await offerAndSign(ctx);
    await signOffer(app, deps, smeId, offer.id);
    deps.config.credit.funding.equityPiastres = 10_000 * 100;              // EGP 10k equity × 9 = EGP 90k of borrowing
    const prep = await app.inject({ method: 'POST', url: '/payout-batches', headers: { ...FIN1, 'idempotency-key': randomUUID() } });
    expect(prep.statusCode).toBe(409);
    expect(prep.json().message).toContain('Leverage cap');
  });
});

describe('covenant tests', () => {
  it('marks a line in breach, tells the bank, stops drawings, and cures it', async () => {
    const ctx = await withoutDemoLine();
    const { app, deps, smeId, bank, clock } = ctx;
    await approveLine(app, lineSpec(bank.id, { covenants: { maxPar30Bps: 500, maxSingleBuyerShareBps: 10_000, maxLeverage: 8, shareTestsFromPiastres: 0 } }));
    await app.inject({ method: 'POST', url: `/funding/banks/${bank.id}/users`, headers: FIN1, payload: { fullName: 'Banker', phone: '+201005550000', role: 'bank_admin' } });
    await app.inject({ method: 'GET', url: '/me', headers: BANKER() });
    const { offer } = await offerAndSign(ctx);
    await signOffer(app, deps, smeId, offer.id);
    await payOutBatch(app);

    expect((await app.inject({ method: 'POST', url: '/funding/lines/check', headers: FIN1 })).json()).toEqual({ checked: 1, breached: 0 });
    const req = (await deps.store.factoring.get(offer.id))!;
    const due = req.dueDate!;
    clock.today = new Date(Date.parse(due) + 35 * 86_400_000).toISOString().slice(0, 10);   // 35 days past due → PAR30 100%
    expect((await app.inject({ method: 'POST', url: '/funding/lines/check', headers: FIN1 })).json()).toEqual({ checked: 1, breached: 1 });
    const [line] = (await deps.store.fundingLines.all()).filter((l) => l.bankId === bank.id);
    expect(line.status).toBe('covenant_breach');
    const sms = (deps.sms as unknown as { sent: { to: string; text: string }[] }).sent.filter((s) => s.to === '+201005550000');
    expect(sms.at(-1)!.text).toContain('PAR30');

    const checks = (await app.inject({ method: 'GET', url: `/bank/${bank.id}/lines/${line.id}/checks`, headers: BANKER() })).json();
    expect(checks).toHaveLength(2);
    expect(checks.some((c: { breaches: string[] }) => c.breaches.length > 0)).toBe(true);

    // The advance is repaid: the line cures at the next test.
    const advance = (await deps.store.factoring.get(offer.id))!;
    const imp = await app.inject({ method: 'POST', url: '/collections/import', headers: FIN1,
      payload: { lines: [{ bankRef: 'B1', valueDate: clock.today, amount: 500_000, narrative: advance.reference }] } });
    expect(imp.json()).toMatchObject({ matched: 1 });
    expect((await deps.store.factoring.get(offer.id))!.status).toBe('settled');
    expect((await app.inject({ method: 'POST', url: '/funding/lines/check', headers: FIN1 })).json()).toEqual({ checked: 1, breached: 0 });
    expect((await deps.store.fundingLines.get(line.id))!.status).toBe('active');
  });
});

describe('Partner Bank Portal', () => {
  it('lets a bank user see only their lines, download the tape, and put a line on hold', async () => {
    const ctx = await setup();
    const { app, deps, smeId } = ctx;
    const [demoLine] = await deps.store.fundingLines.all();
    const bankId = demoLine.bankId;

    expect((await app.inject({ method: 'GET', url: `/bank/${bankId}/lines`, headers: BANKER() })).statusCode).toBe(403);
    await app.inject({ method: 'POST', url: `/funding/banks/${bankId}/users`, headers: FIN1, payload: { fullName: 'Viewer', phone: '+201005550001', role: 'bank_viewer' } });
    const inv = await app.inject({ method: 'POST', url: `/funding/banks/${bankId}/users`, headers: FIN1, payload: { fullName: 'Admin', phone: '+201005550000', role: 'bank_admin' } });
    expect(inv.statusCode).toBe(201);
    const me = (await app.inject({ method: 'GET', url: '/me', headers: BANKER() })).json();
    expect(me.banks).toEqual([{ bankId, name: 'Partner Bank (demo)', roles: ['bank_admin'] }]);

    const { offer } = await offerAndSign(ctx);
    await signOffer(app, deps, smeId, offer.id);
    await payOutBatch(app);

    const lines = (await app.inject({ method: 'GET', url: `/bank/${bankId}/lines`, headers: BANKER() })).json();
    expect(lines).toHaveLength(1);
    expect(lines[0].metrics.advances).toBe(1);
    expect(lines[0]).not.toHaveProperty('createdBy');

    const tape = await app.inject({ method: 'GET', url: `/bank/${bankId}/lines/${demoLine.id}/tape.csv`, headers: BANKER() });
    expect(tape.headers['content-type']).toContain('text/csv');
    const rows = tape.body.trim().split('\n');
    expect(rows[0]).toContain('reference,eta_uuid');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain(offer.reference);

    // Another bank's user cannot see this bank.
    const other = (await app.inject({ method: 'POST', url: '/funding/banks', headers: FIN1, payload: { name: 'Other Bank', code: 'OTH' } })).json();
    expect((await app.inject({ method: 'GET', url: `/bank/${other.id}/lines`, headers: BANKER() })).statusCode).toBe(403);

    // A viewer cannot put the line on hold; an admin can, and it stops new payouts.
    const viewer = { ...BANKER(), 'x-actor': 'kc-viewer', 'x-phone': '+201005550001' };
    await app.inject({ method: 'GET', url: '/me', headers: viewer });
    expect((await app.inject({ method: 'POST', url: `/bank/${bankId}/lines/${demoLine.id}/hold`, headers: viewer, payload: { hold: true, reason: 'Review' } })).statusCode).toBe(403);
    const hold = await app.inject({ method: 'POST', url: `/bank/${bankId}/lines/${demoLine.id}/hold`, headers: BANKER(), payload: { hold: true, reason: 'Annual credit review' } });
    expect(hold.json().status).toBe('held_by_bank');

    const second = await offerAndSign(ctx, 'INV-2026-102');
    expect(JSON.stringify(second.res.json())).toContain('no funding available');

    const release = await app.inject({ method: 'POST', url: `/bank/${bankId}/lines/${demoLine.id}/hold`, headers: BANKER(), payload: { hold: false } });
    expect(release.json().status).toBe('active');
    const audit = (await deps.store.audit.all()).map((a) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['bank_user.invited', 'bank_user.joined', 'bank.tape_downloaded', 'funding_line.held', 'funding_line.released']));
  });
});
