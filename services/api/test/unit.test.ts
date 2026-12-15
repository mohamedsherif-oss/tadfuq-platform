import { describe, expect, it } from 'vitest';
import { defaultCreditPolicy } from '../src/config/index.js';
import type { Counterparty, Invoice, Sme } from '../src/domain/types.js';
import { isValidEgyptianIban, makeEgyptianIban } from '../src/lib/iban.js';
import { applyBps, discountFor } from '../src/lib/money.js';
import { assessInvoice, gradeFor, netAmount, scoreBuyer } from '../src/modules/credit/scoring.js';

const TODAY = '2026-11-26';

describe('money and IBAN helpers', () => {
  it('computes basis points and simple-interest discounts in whole piastres', () => {
    expect(applyBps(1_000_000, 9_000)).toBe(900_000);
    // EGP 100,000 for 73 days at 28% a year = EGP 5,600
    expect(discountFor(10_000_000, 2_800, 73)).toBe(560_000);
  });

  it('validates Egyptian IBANs with the mod-97 checksum', () => {
    const iban = makeEgyptianIban('0019000500000000263180002');
    expect(iban).toMatch(/^EG\d{27}$/);
    expect(isValidEgyptianIban(iban)).toBe(true);
    expect(isValidEgyptianIban(iban.slice(0, -1) + (iban.endsWith('1') ? '2' : '1'))).toBe(false);
    expect(isValidEgyptianIban('GB82WEST12345698765432')).toBe(false);
  });
});

const buyer = (over: Partial<Counterparty> = {}): Counterparty => ({
  id: 'b1', taxRegistrationNo: '300000009', legalName: 'Buyer', blocked: false, defaultPaymentTermsDays: 60, ...over,
});
const sme: Sme = {
  id: 's1', legalName: 'SME', taxRegistrationNo: '200000009', status: 'active', etaOnboardedOn: '2024-01-01', iscoreScore: 700,
  kycStatus: 'verified', createdAt: TODAY,
};
const invoice = (over: Partial<Invoice> = {}): Invoice => ({
  id: 'i1', smeId: 's1', etaUuid: 'u1', docType: 'I', etaStatus: 'Valid', direction: 'receivable', counterpartyId: 'b1',
  issuedAt: '2026-11-10T10:00:00Z', dueDate: '2027-01-09', dueDateSource: 'eta_payment_terms', totalPiastres: 50_000_000, ...over,
});
const history = (daysLate: number, count = 6) => Array.from({ length: count }, (_, k) => {
  const due = `2026-0${k + 1}-15`;
  const paid = new Date(Date.parse(`${due}T00:00:00Z`) + daysLate * 86_400_000).toISOString().slice(0, 10);
  return { counterpartyId: 'b1', dueDate: due, paidAt: paid, totalPiastres: 10_000_000 };
});
const sellerInvoices = Array.from({ length: 6 }, (_, k) => invoice({ id: `h${k}`, issuedAt: `2026-0${k + 5}-10T10:00:00Z` }));

describe('credit engine', () => {
  it('scores a punctual buyer above a slow one', () => {
    const fast = scoreBuyer(history(2), buyer({ iscoreBand: 'A' }), TODAY);
    const slow = scoreBuyer(history(40), buyer({ iscoreBand: 'C' }), TODAY);
    expect(fast.score).toBeGreaterThan(80);
    expect(slow.score).toBeLessThan(40);
  });

  it('nets credit notes against the invoice they reference', () => {
    const cn = invoice({ id: 'c1', etaUuid: 'c1', docType: 'C', totalPiastres: 2_000_000, referencesUuid: 'u1' });
    expect(netAmount(invoice(), [cn])).toBe(48_000_000);
  });

  it('accepts a good invoice and prices it by grade', () => {
    const r = assessInvoice({
      invoice: invoice(), adjustments: [], sme, smeInvoices: sellerInvoices, buyer: buyer({ iscoreBand: 'A' }),
      buyerHistory: history(2), buyerExposurePiastres: 0, alreadyFinanced: false, today: TODAY, policy: defaultCreditPolicy,
    });
    expect(r.eligible).toBe(true);
    expect(r.grade).toBe('A');
    expect(r.advancePiastres).toBe(45_000_000);                         // 90% advance
    expect(r.annualRateBps).toBe(defaultCreditPolicy.costOfFundsBps + defaultCreditPolicy.riskMarginBps.A);
    expect(r.discountPiastres).toBe(discountFor(45_000_000, r.annualRateBps, 44));
  });

  it('explains every reason an invoice is declined', () => {
    const r = assessInvoice({
      invoice: invoice({ etaStatus: 'Cancelled', dueDate: '2026-11-30' }), adjustments: [], sme: { ...sme, kycStatus: 'pending' },
      smeInvoices: sellerInvoices, buyer: buyer(), buyerHistory: history(2), buyerExposurePiastres: 0,
      alreadyFinanced: true, today: TODAY, policy: defaultCreditPolicy,
    });
    expect(r.eligible).toBe(false);
    expect(r.reasons.join(' | ')).toMatch(/Cancelled/);
    expect(r.reasons.join(' | ')).toMatch(/already financed/);
    expect(r.reasons.join(' | ')).toMatch(/identity checks/);
    expect(r.reasons.join(' | ')).toMatch(/below the 7-day minimum/);
    expect(r.advancePiastres).toBe(0);
  });

  it('enforces the buyer limit', () => {
    const r = assessInvoice({
      invoice: invoice(), adjustments: [], sme, smeInvoices: sellerInvoices, buyer: buyer({ iscoreBand: 'A' }),
      buyerHistory: history(2), buyerExposurePiastres: defaultCreditPolicy.buyerLimitPiastres.A, alreadyFinanced: false,
      today: TODAY, policy: defaultCreditPolicy,
    });
    expect(r.eligible).toBe(false);
    expect(r.reasons).toContain('Financing this invoice would exceed the buyer limit');
  });

  it('maps scores to grades', () => {
    expect([gradeFor(80), gradeFor(65), gradeFor(50), gradeFor(30)]).toEqual(['A', 'B', 'C', 'D']);
  });
});
