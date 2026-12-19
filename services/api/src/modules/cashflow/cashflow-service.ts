import { createHash } from 'node:crypto';
import type { ForecastClient, ForecastItem, ForecastRequest, ForecastResponse, RecurringOutflow } from '../../adapters/forecast.js';
import type { SmsSender } from '../../adapters/sms.js';
import type { CashflowPolicy } from '../../config/index.js';
import type { CashflowSettings, FactoringRequest, Sme, StoredForecast } from '../../domain/types.js';
import { addDays, daysBetween } from '../../lib/dates.js';
import { AppError, unprocessable } from '../../lib/errors.js';
import { toEgp } from '../../lib/money.js';
import type { Store } from '../../repositories/store.js';
import { netAmount } from '../credit/scoring.js';
import type { AdvancePosition } from '../factoring/advance-account.js';

export interface CashflowInput {
  openingBalanceEgp: number;          // from the SME's bank feed, or entered by the SME
  minBufferEgp: number;               // the SME's safety cushion
  horizonDays?: number;
  recurringOutflows?: RecurringOutflow[]; // salaries, rent, loan installments
  balanceAsOf?: string;
}

export interface CashflowDeps {
  store: Store;
  client: ForecastClient;
  sms: SmsSender;
  policy: CashflowPolicy;
  positionOf: (req: FactoringRequest) => Promise<AdvancePosition>;
  today: () => string;
}

const LIVE_ADVANCE: FactoringRequest['status'][] = ['offered', 'accepted', 'in_batch', 'disbursed', 'defaulted'];
const UNPAID_SUPPLIER: string[] = ['pending_approval', 'approved', 'submitted'];
const egp = (p: number) => toEgp(p);

/**
 * Cash-flow manager: turns the SME's open receivables and payables, scheduled
 * supplier payments and Tadfuq advances into a forecast request, calls the
 * Python forecasting service, stores the result, links any predicted gap back
 * to invoices Tadfuq could finance, and alerts the SME to new gaps.
 */
export class CashflowService {
  constructor(private readonly d: CashflowDeps) {}

  async buildRequest(sme: Sme, input: CashflowInput, today: string): Promise<{ request: ForecastRequest; notes: string[] }> {
    const notes: string[] = [];
    const all = (await this.d.store.invoices.bySme(sme.id)).filter((i) => i.etaStatus === 'Valid');
    const adjustments = all.filter((i) => i.docType !== 'I');
    const open = all.filter((i) => i.docType === 'I' && !i.paidAt);
    const cpIds = [...new Set(all.map((i) => i.counterpartyId))];
    const cps = new Map((await Promise.all(cpIds.map((id) => this.d.store.counterparties.get(id))))
      .filter((c) => c !== undefined).map((c) => [c.id, c.taxRegistrationNo]));
    const name = (id: string) => cps.get(id) ?? id;
    const nextDay = addDays(today, 1);

    // Advances change who receives the buyer's money and add repayments and rebates.
    const advances = (await this.d.store.factoring.bySme(sme.id)).filter((r) => r.kind === 'factoring' && LIVE_ADVANCE.includes(r.status) && r.status !== 'offered');
    const inAdvance = new Map<string, FactoringRequest>();
    for (const r of advances) for (const id of r.invoiceIds) inAdvance.set(id, r);

    const receivables: ForecastItem[] = [];
    const payables: ForecastItem[] = [];
    for (const i of open.filter((x) => x.direction === 'receivable')) {
      const adv = inAdvance.get(i.id);
      const amount = netAmount(i, adjustments);
      if (!adv || adv.collectionRoute === 'undisclosed') receivables.push({ id: i.id, counterparty: name(i.counterpartyId), amount: egp(amount), due_date: i.dueDate });
    }
    for (const r of advances) {
      const share = (await Promise.all(r.invoiceIds.map((id) => this.d.store.invoices.get(id)))).filter((x) => x && !x.paidAt);
      const net = share.reduce((a, x) => a + netAmount(x!, adjustments), 0);
      const due = r.dueDate ?? share.map((x) => x!.dueDate).sort().at(-1) ?? today;
      if (r.status === 'accepted' || r.status === 'in_batch') {
        receivables.push({ id: `payout:${r.id}`, counterparty: 'tadfuq', amount: egp(r.advancePiastres - r.discountPiastres - r.feePiastres), due_date: nextDay });
        if (r.collectionRoute === 'undisclosed') payables.push({ id: `repay:${r.id}`, counterparty: 'tadfuq', amount: egp(r.advancePiastres), due_date: due });
        else if (net > r.advancePiastres) receivables.push({ id: `rebate:${r.id}`, counterparty: name(share[0]!.counterpartyId), amount: egp(net - r.advancePiastres), due_date: due });
        continue;
      }
      const pos = await this.d.positionOf(r);
      if (pos.rebateDuePiastres > 0) receivables.push({ id: `rebate-due:${r.id}`, counterparty: 'tadfuq', amount: egp(pos.rebateDuePiastres), due_date: nextDay });
      if (pos.totalDuePiastres <= 0) continue;
      if (r.collectionRoute === 'undisclosed') {
        payables.push({ id: `repay:${r.id}`, counterparty: 'tadfuq', amount: egp(pos.totalDuePiastres), due_date: due < today ? today : due });
      } else if (net > pos.totalDuePiastres && share.length) {
        // The buyer pays Tadfuq; what is left over comes back to the SME as a rebate when the buyer pays.
        receivables.push({ id: `rebate:${r.id}`, counterparty: name(share[0]!.counterpartyId), amount: egp(net - pos.totalDuePiastres), due_date: due });
      }
    }

    // Payables: what is still open after the payments already being made, and those payments on their dates.
    const payments = (await this.d.store.supplierPayments.bySme(sme.id)).filter((p) => UNPAID_SUPPLIER.includes(p.status) || p.status === 'paid');
    for (const i of open.filter((x) => x.direction === 'payable')) {
      const covered = payments.filter((p) => p.etaInvoiceUuid === i.etaUuid).reduce((a, p) => a + p.amountPiastres, 0);
      const left = netAmount(i, adjustments) - covered;
      if (left > 0) payables.push({ id: i.id, counterparty: name(i.counterpartyId), amount: egp(left), due_date: i.dueDate });
    }
    const unpaid = payments.filter((p) => UNPAID_SUPPLIER.includes(p.status) && p.mode === 'own_funds');
    for (const p of unpaid) payables.push({ id: `payment:${p.id}`, counterparty: 'supplier-payment', amount: egp(p.amountPiastres), due_date: p.scheduledFor < today ? today : p.scheduledFor });
    if (unpaid.length) notes.push(`${unpaid.length} scheduled supplier payment(s) included`);
    if (advances.length) notes.push(`${advances.length} Tadfuq advance(s) included: payouts, repayments and rebates`);

    const buyerIds = [...new Set(open.filter((o) => o.direction === 'receivable').map((o) => o.counterpartyId))];
    const history = (await Promise.all(buyerIds.map((id) => this.d.store.invoices.byCounterparty(id)))).flat()
      .filter((i) => i.direction === 'receivable' && i.docType === 'I' && i.etaStatus === 'Valid')
      .map((i) => ({ counterparty: name(i.counterpartyId), due_date: i.dueDate, paid_date: i.paidAt ?? null }));

    return {
      request: {
        as_of: today,
        opening_balance: input.openingBalanceEgp,
        horizon_days: input.horizonDays ?? 90,
        min_buffer: input.minBufferEgp,
        receivables,
        payables,
        history,
        recurring_outflows: input.recurringOutflows ?? [],
      },
      notes,
    };
  }

  /** Raw forecast (kept for callers that pass every input). */
  async forecast(sme: Sme, input: CashflowInput, today: string): Promise<ForecastResponse> {
    return this.call((await this.buildRequest(sme, input, today)).request);
  }

  private async call(req: ForecastRequest) {
    try { return await this.d.client.forecast(req); }
    catch { throw new AppError(503, 'forecast_unavailable', 'The forecast is not available right now. Please try again shortly'); }
  }

  // --- Saved inputs -----------------------------------------------------------------------------------------
  async saveSettings(sme: Sme, input: { openingBalancePiastres: number; balanceAsOf: string; minBufferPiastres: number; horizonDays: number;
    recurring: CashflowSettings['recurring']; alerts: boolean }, actor: string) {
    if (input.balanceAsOf > this.d.today()) throw unprocessable('The balance date cannot be in the future');
    const s: CashflowSettings = { smeId: sme.id, ...input, updatedBy: actor, updatedAt: new Date().toISOString() };
    await this.d.store.cashflow.putSettings(s);
    await this.d.store.audit.append({ actor, action: 'cashflow.settings_saved', entity: 'sme', entityId: sme.id,
      details: { balanceAsOf: s.balanceAsOf, horizonDays: s.horizonDays, recurring: s.recurring.length, alerts: s.alerts } });
    return this.viewSettings(s);
  }

  viewSettings(s: CashflowSettings) {
    return { openingBalance: egp(s.openingBalancePiastres), balanceAsOf: s.balanceAsOf, minBuffer: egp(s.minBufferPiastres), horizonDays: s.horizonDays,
      recurringOutflows: s.recurring.map((r) => ({ name: r.name, amount: egp(r.amountPiastres), day_of_month: r.dayOfMonth })), alerts: s.alerts, updatedAt: s.updatedAt };
  }

  private inputFrom(s: CashflowSettings): CashflowInput {
    return { openingBalanceEgp: egp(s.openingBalancePiastres), minBufferEgp: egp(s.minBufferPiastres), horizonDays: s.horizonDays, balanceAsOf: s.balanceAsOf,
      recurringOutflows: s.recurring.map((r) => ({ name: r.name, amount: egp(r.amountPiastres), day_of_month: r.dayOfMonth })) };
  }

  // --- Run, store, show -------------------------------------------------------------------------------------
  /** Runs the forecast with the given inputs, or the saved ones, stores it and returns it ready for the portal. */
  async run(sme: Sme, actor: string, input?: CashflowInput) {
    const today = this.d.today();
    const settings = await this.d.store.cashflow.settings(sme.id);
    const inp = input ?? (settings && this.inputFrom(settings));
    if (!inp) throw unprocessable('Enter your bank balance and safety buffer first');
    const { request, notes } = await this.buildRequest(sme, inp, today);
    const result = await this.call(request);
    const view = await this.annotate(sme, result, inp, notes, today);
    const stored: StoredForecast = {
      id: this.d.store.newId(), smeId: sme.id, asOf: today, modelVersion: result.model_version,
      requestHash: createHash('sha256').update(JSON.stringify(request)).digest('hex'), result: view, requestedBy: actor, createdAt: new Date().toISOString(),
    };
    await this.d.store.cashflow.putForecast(stored);
    return { id: stored.id, createdAt: stored.createdAt, ...view };
  }

  private async annotate(sme: Sme, r: ForecastResponse, inp: CashflowInput, notes: string[], today: string) {
    const facilityOpen = sme.facility?.status === 'active' && (!sme.facility.reviewDueOn || sme.facility.reviewDueOn >= today);
    const candidates = await Promise.all(r.financing_candidates.filter((c) => !c.receivable_id.includes(':')).map(async (c) => {
      const inv = await this.d.store.invoices.get(c.receivable_id);
      const busy = inv ? (await this.d.store.factoring.byInvoice(inv.id)).some((x) => LIVE_ADVANCE.includes(x.status)) : true;
      return { ...c, internalId: inv?.internalId, etaUuid: inv?.etaUuid, dueDate: inv?.dueDate,
        financeable: Boolean(inv) && !busy && facilityOpen, reason: !inv ? 'Not an invoice' : busy ? 'Already in a financing request' : !facilityOpen ? 'No active financing facility' : undefined };
    }));
    const stale = inp.balanceAsOf ? daysBetween(inp.balanceAsOf, today) > this.d.policy.staleBalanceDays : false;
    if (stale) notes.push(`Your bank balance is from ${inp.balanceAsOf}: update it for a better forecast`);
    const lowest = r.daily.length ? r.daily.reduce((m, x) => (x.p50 < m.p50 ? x : m), r.daily[0]) : undefined;
    return {
      ...r,
      financing_candidates: candidates,
      summary: {
        openingBalance: inp.openingBalanceEgp, minBuffer: inp.minBufferEgp, horizonDays: inp.horizonDays ?? 90, balanceAsOf: inp.balanceAsOf,
        staleBalance: stale, gaps: r.gaps.length, lowestP50: lowest && { date: lowest.date, amount: lowest.p50 },
        financeable: candidates.filter((c) => c.financeable).reduce((a, c) => a + c.amount, 0),
      },
      notes,
    };
  }

  async overview(sme: Sme) {
    const [settings, latest, alerts] = await Promise.all([
      this.d.store.cashflow.settings(sme.id), this.d.store.cashflow.latestForecast(sme.id), this.d.store.cashflow.alerts(sme.id),
    ]);
    return {
      settings: settings && this.viewSettings(settings),
      latest: latest && { id: latest.id, createdAt: latest.createdAt, modelVersion: latest.modelVersion, ...(latest.result as object) },
      alerts: alerts.filter((a) => a.gapStart >= this.d.today()).map((a) => ({ gapStart: a.gapStart, shortfall: egp(a.shortfallPiastres), probability: a.probability, sentAt: a.sentAt })),
    };
  }

  /** Daily: re-forecast every SME with saved inputs and alerts on, and tell them about new likely gaps (once per gap). */
  async dailyRun(): Promise<{ forecasts: number; alerts: number; failed: number }> {
    let forecasts = 0; let alerts = 0; let failed = 0;
    for (const s of (await this.d.store.cashflow.allSettings()).filter((x) => x.alerts)) {
      const sme = await this.d.store.smes.get(s.smeId);
      if (!sme || sme.status !== 'active') continue;
      let f;
      try { f = await this.run(sme, 'system:jobs'); forecasts++; } catch { failed++; continue; }
      for (const g of f.gaps.filter((x) => x.probability >= this.d.policy.alertMinProbability && x.start >= this.d.today())) {
        const fresh = await this.d.store.cashflow.putAlert({ id: this.d.store.newId(), smeId: sme.id, gapStart: g.start,
          shortfallPiastres: Math.round(g.shortfall * 100), probability: g.probability, forecastId: f.id, sentAt: new Date().toISOString() });
        if (!fresh) continue;
        alerts++;
        const fin = f.summary.financeable;
        const text = `Tadfuq: your cash may fall EGP ${Math.round(g.shortfall).toLocaleString('en')} below your buffer from ${g.start} (${Math.round(g.probability * 100)}% likely).`
          + (fin > 0 ? ` Invoices worth EGP ${Math.round(fin).toLocaleString('en')} could be financed.` : '')
          + ` / تدفق: قد ينخفض رصيدك عن الحد الآمن بمبلغ ${Math.round(g.shortfall).toLocaleString('en')} جنيه ابتداءً من ${g.start}.`;
        for (const u of (await this.d.store.companyUsers.bySme(sme.id)).filter((x) => x.status === 'active' && ['owner', 'finance_manager'].includes(x.role))) {
          await this.d.sms.send({ to: u.phone, text, purpose: 'notice' }).catch(() => undefined);
        }
        await this.d.store.audit.append({ actor: 'system:jobs', action: 'cashflow.gap_alert', entity: 'sme', entityId: sme.id, details: { gapStart: g.start, probability: g.probability } });
      }
    }
    return { forecasts, alerts, failed };
  }
}
