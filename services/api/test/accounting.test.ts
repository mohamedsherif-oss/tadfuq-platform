import { describe, expect, it } from 'vitest';
import { MockAccounting, OdooAccounting } from '../src/adapters/accounting.js';
import type { MockLoanCore } from '../src/adapters/loan-core.js';
import { ACCOUNTS } from '../src/config/index.js';
import { accountingDaily, factoringDailyRun, feeInvoices } from '../src/jobs/handlers.js';
import { addDays } from '../src/lib/dates.js';
import { byInternalId, cust, payOutBatch, setup, signOffer, staff, TODAY } from './helpers.js';

const FIN = staff('finance1@tadfuq.test', 'finance');
const C = Object.fromEntries(Object.entries(ACCOUNTS).map(([k, v]) => [k, v.code])) as Record<keyof typeof ACCOUNTS, string>;
type Ctx = Awaited<ReturnType<typeof setup>>;

/** INV-2026-101 (net EGP 430k, due 2027-01-05) financed on the undisclosed route and paid out today. */
async function financed(ctx?: Ctx) {
  const c = ctx ?? await setup();
  const inv = await byInternalId(c.deps, c.smeId, 'INV-2026-101');
  const { offer } = (await c.app.inject({ method: 'POST', url: `/smes/${c.smeId}/factoring/offers`, headers: cust(c.smeId), payload: { invoiceIds: [inv.id] } })).json();
  await signOffer(c.app, c.deps, c.smeId, offer.id);
  await payOutBatch(c.app);
  const req = (await c.deps.store.factoring.get(offer.id))!;
  return { ...c, offer, req, gl: c.deps.accounting as MockAccounting };
}
const tb = async (ctx: Ctx, asOf: string) => {
  const r = (await ctx.app.inject({ method: 'GET', url: `/accounting/trial-balance?asOf=${asOf}`, headers: FIN })).json();
  const bal = (code: string) => r.rows.filter((x: { account: string }) => x.account === code).reduce((a: number, x: { balancePiastres: number }) => a + x.balancePiastres, 0);
  return { ...r, bal };
};
const post = (ctx: Ctx, date: string) => ctx.app.inject({ method: 'POST', url: '/accounting/journals', headers: FIN, payload: { date } });
const reconcile = async (ctx: Ctx, asOf: string) => (await ctx.app.inject({ method: 'POST', url: '/accounting/reconcile', headers: FIN, payload: { asOf } })).json();

describe('sub-ledger to general ledger', () => {
  it('books the payout, posts one balanced journal, posts nothing twice, and reconciles', async () => {
    const ctx = await financed();
    const { req, gl } = ctx;
    const t = await tb(ctx, TODAY);
    expect(t.totals.balanced).toBe(true);
    expect(t.bal(C.receivables)).toBe(req.advancePiastres);
    expect(t.bal(C.unearnedDiscount)).toBe(-req.discountPiastres);
    expect(t.bal(C.feeIncome)).toBe(-req.feePiastres);
    expect(t.bal(C.borrowings)).toBe(-Math.round(req.advancePiastres * req.fundingShareBps! / 10_000));
    expect(t.bal(C.insuranceExpense)).toBe(req.insurance!.premiumPiastres);
    expect(t.rows.find((r: { account: string }) => r.account === C.borrowings).analytic).toMatch(/^FL-[0-9A-F]{8}$/);

    const first = await post(ctx, TODAY);
    expect(first.statusCode).toBe(201);
    expect(first.json().journal).toMatchObject({ ref: `TQ-GL-${TODAY}-1`, status: 'posted', moveId: 'MOVE-1' });
    expect((await post(ctx, TODAY)).json().journal).toBeNull();                          // nothing new: nothing posted
    expect(gl.moves).toHaveLength(1);
    expect(gl.moves[0].journalCode).toBe('TQF');

    const r = await reconcile(ctx, TODAY);
    expect(r).toMatchObject({ status: 'ok', unpostedJournals: 0, loanCore: [] });
    expect(r.accounts.every((a: { difference: number }) => a.difference === 0)).toBe(true);
    expect((await post(ctx, addDays(TODAY, 1))).statusCode).toBe(422);                   // no future days
    expect((await ctx.app.inject({ method: 'GET', url: '/accounting/journals', headers: cust(ctx.smeId) })).statusCode).toBe(403);
  });

  it('earns the discount over the term and closes everything at settlement', async () => {
    const ctx = await financed();
    const { req, clock, app } = ctx;
    await post(ctx, TODAY);
    const term = 40;                                                                      // 2026-11-26 → 2027-01-05
    const day10 = addDays(TODAY, 10);
    clock.today = day10;
    const j = (await post(ctx, day10)).json().journal;
    expect(j.lines).toEqual([
      { account: C.unearnedDiscount, label: ACCOUNTS.unearnedDiscount.name, debit: Math.floor(req.discountPiastres * 10 / term), credit: 0 },
      { account: C.discountIncome, label: ACCOUNTS.discountIncome.name, debit: 0, credit: Math.floor(req.discountPiastres * 10 / term) },
    ]);

    // The SME repays the advance plus EGP 5,000 more than it owes.
    await app.inject({ method: 'POST', url: '/collections/import', headers: FIN,
      payload: { lines: [{ bankRef: 'B1', valueDate: day10, amount: req.advancePiastres / 100 + 5_000, narrative: `Repayment ${req.reference}` }] } });
    expect((await ctx.deps.store.factoring.get(req.id))!.status).toBe('settled');
    await post(ctx, day10);
    const t = await tb(ctx, day10);
    expect(t.bal(C.receivables)).toBe(0);
    expect(t.bal(C.unearnedDiscount)).toBe(0);
    expect(t.bal(C.discountIncome)).toBe(-req.discountPiastres);
    expect(t.bal(C.borrowings)).toBe(0);
    expect(t.bal(C.rebatesPayable)).toBe(-5_000 * 100);
    expect(t.bal(C.collectionBank)).toBe(req.advancePiastres + 5_000 * 100);
    expect((await reconcile(ctx, day10)).status).toBe('ok');
  });

  it('keeps a failed posting, reports it at reconciliation and retries it', async () => {
    const ctx = await financed();
    ctx.gl.failNext = true;
    expect((await post(ctx, TODAY)).json().journal).toMatchObject({ status: 'failed', error: 'Odoo is unreachable' });
    const r = await reconcile(ctx, TODAY);
    expect(r.status).toBe('differences');
    expect(r.unpostedJournals).toBe(1);
    expect(r.accounts.find((a: { account: string }) => a.account === C.receivables).difference).toBe(ctx.req.advancePiastres);
    const again = (await post(ctx, TODAY)).json();
    expect(again).toMatchObject({ journal: null, retried: 1 });
    expect((await ctx.app.inject({ method: 'GET', url: '/accounting/journals', headers: FIN })).json()[0]).toMatchObject({ status: 'posted', attempts: 2 });
    expect((await reconcile(ctx, TODAY)).status).toBe('ok');
  });

  it('puts unidentified receipts in suspense and catches a loan-core difference', async () => {
    const ctx = await financed();
    await ctx.app.inject({ method: 'POST', url: '/collections/import', headers: FIN,
      payload: { lines: [{ bankRef: 'X1', valueDate: TODAY, amount: 1_234.56, narrative: 'No reference' }] } });
    expect((await tb(ctx, TODAY)).bal(C.suspense)).toBe(-123_456);
    await post(ctx, TODAY);
    (ctx.deps.loanCore as MockLoanCore).repayments.push({ contractId: ctx.req.loanCoreRef!, amountPiastres: 100, date: TODAY, reference: 'stray' });
    const r = await reconcile(ctx, TODAY);
    expect(r.status).toBe('differences');
    expect(r.loanCore).toEqual([{ reference: ctx.req.reference, contractId: ctx.req.loanCoreRef, subledger: ctx.req.advancePiastres, loanCore: ctx.req.advancePiastres - 100, difference: 100 }]);
    expect((await ctx.app.inject({ method: 'GET', url: '/accounting/reconciliations', headers: staff('ro@t', 'readonly') })).json()).toHaveLength(1);
  });

  it('books late interest, the write-off (less unearned discount) and recoveries', async () => {
    const ctx = await financed();
    const { app, deps, req, clock } = ctx;
    clock.today = addDays('2027-01-05', 90);
    await factoringDailyRun(deps);
    const prop = (await app.inject({ method: 'POST', url: `/factoring/${req.id}/write-off`, headers: staff('c@t', 'credit'), payload: { reason: 'Buyer insolvent; legal action opened' } })).json();
    await app.inject({ method: 'POST', url: `/approvals/${prop.id}/decide`, headers: staff('head@t', 'head_of_credit'), payload: { decision: 'approve' } });
    await app.inject({ method: 'POST', url: '/collections/import', headers: FIN,
      payload: { lines: [{ bankRef: 'REC-1', valueDate: clock.today, amount: 100_000, narrative: `Recovery ${req.reference}` }] } });
    const t = await tb(ctx, clock.today);
    expect(t.totals.balanced).toBe(true);
    expect(t.bal(C.receivables)).toBe(0);
    expect(t.bal(C.unearnedDiscount)).toBe(0);
    expect(t.bal(C.lateInterestIncome)).toBeLessThan(0);
    expect(t.bal(C.recoveries)).toBe(-100_000 * 100);
    expect(t.bal(C.discountIncome)).toBe(-req.discountPiastres);                       // earned by the due date, before the write-off
    expect(t.bal(C.creditLosses)).toBe(req.advancePiastres);
    expect(t.bal(C.borrowings)).toBe(0);
    // The daily job journals yesterday and reconciles it.
    clock.today = addDays(clock.today, 1);
    expect(await accountingDaily(deps)).toMatchObject({ status: 'posted', reconciliation: 'ok' });
  });
});

describe('fee tax invoices', () => {
  it('raises one invoice per payout in Odoo, follows its ETA status and lets the SME download it', async () => {
    const ctx = await financed();
    const { app, deps, smeId, req, gl } = ctx;
    expect(await feeInvoices(deps)).toEqual({ issued: 1, failed: 0, eta: { checked: 1, valid: 1, problems: 0 } });
    expect(await feeInvoices(deps)).toEqual({ issued: 0, failed: 0, eta: { checked: 0, valid: 0, problems: 0 } });
    expect(gl.invoices[0]).toMatchObject({ ref: `FEE-${req.reference}`, partner: { taxRegistrationNo: (await deps.store.smes.get(smeId))!.taxRegistrationNo } });
    expect(gl.invoices[0].lines[0]).toMatchObject({ accountCode: C.feeIncome, amountPiastres: req.feePiastres, taxBps: 0 });
    expect(gl.invoices[0].lines[0].labelAr).toContain('رسوم');

    const list = (await app.inject({ method: 'GET', url: `/smes/${smeId}/fee-invoices`, headers: cust(smeId, 'v@sme', 'viewer') })).json();
    expect(list).toEqual([expect.objectContaining({ reference: req.reference, total: req.feePiastres / 100, etaStatus: 'valid' })]);
    const pdf = await app.inject({ method: 'GET', url: `/smes/${smeId}/fee-invoices/${list[0].id}/pdf`, headers: cust(smeId) });
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.body.startsWith('%PDF')).toBe(true);
    const other = await deps.store.smes.put({ ...(await deps.store.smes.get(smeId))!, id: deps.store.newId(), taxRegistrationNo: '311111111' });
    expect((await app.inject({ method: 'GET', url: `/smes/${other.id}/fee-invoices/${list[0].id}/pdf`, headers: cust(other.id) })).statusCode).toBe(404);
  });

  it('splits VAT out of the fee when a rate is set', async () => {
    const ctx = await setup();
    ctx.deps.config.accounting.feeTaxBps = 1_400;                                        // 14%: placeholder until the tax advisor confirms
    const { req, gl } = await financed(ctx);
    const tax = Math.round(req.feePiastres * 1_400 / 11_400);
    const t = await tb(ctx, TODAY);
    expect(t.bal(C.vatOutput)).toBe(-tax);
    expect(t.bal(C.feeIncome)).toBe(-(req.feePiastres - tax));
    await feeInvoices(ctx.deps);
    expect(gl.invoices[0].lines[0]).toMatchObject({ amountPiastres: req.feePiastres - tax, taxBps: 1_400 });
  });
});

describe('Odoo adapter', () => {
  it('posts with decimal strings over JSON-RPC, is idempotent by ref, and reads balances', async () => {
    const calls: { service: string; method: string; args: unknown[] }[] = [];
    const moves: { id: number; ref: string }[] = [];
    const fake = (async (_url: string, init: { body: string }) => {
      const { params } = JSON.parse(init.body) as { params: { service: string; method: string; args: unknown[] } };
      calls.push(params);
      const [, , , model, method, args] = params.args as [string, number, string, string, string, unknown[]];
      let result: unknown;
      if (params.service === 'common') result = 7;
      else if (model === 'account.move' && method === 'search_read') {
        const ref = ((args[0] as unknown[][])[0] as string[])[2];
        result = moves.filter((m) => m.ref === ref).map((m) => ({ id: m.id }));
      } else if (method === 'search_read') result = [{ id: 11 }];
      else if (model === 'account.move' && method === 'create') { const id = 100 + moves.length; moves.push({ id, ref: (args[0] as { ref: string }).ref }); result = id; }
      else if (method === 'action_post') result = true;
      else if (method === 'read_group') result = [{ account_id: [11, '120100 Factoring receivables'], balance: 387000.5 }];
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const odoo = new OdooAccounting({ url: 'https://erp.test', db: 'tadfuq', username: 'api', apiKey: 'k', journalCode: 'TQF', salesJournalCode: 'INV' }, fake);
    const j = { ref: 'TQ-GL-2026-12-15-1', date: '2026-12-15', journalCode: 'TQF', narration: 'n',
      lines: [{ accountCode: '120100', label: 'a', debitPiastres: 38_700_050, creditPiastres: 0 }, { accountCode: '110200', label: 'b', debitPiastres: 0, creditPiastres: 38_700_050 }] };
    expect(await odoo.postJournal(j)).toEqual({ moveId: '100' });
    const create = calls.find((c) => (c.args as string[])[4] === 'create')!;
    const lines = ((create.args as unknown[])[5] as { line_ids: [number, number, Record<string, string>][] }[])[0].line_ids;
    expect(lines[0][2]).toMatchObject({ debit: '387000.50', credit: '0.00', account_id: 11 });
    expect(await odoo.postJournal(j)).toEqual({ moveId: '100' });                         // found by ref, not created again
    expect(moves).toHaveLength(1);
    expect(await odoo.balances('2026-12-15', ['120100', '110200'])).toEqual({ '120100': 38_700_050, '110200': 0 });
    await expect(odoo.postJournal({ ...j, ref: 'x', lines: [{ ...j.lines[0] }] })).rejects.toThrow(/not balanced/);
  });
});
