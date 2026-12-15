import { describe, expect, it } from 'vitest';
import { defaultCreditPolicy, defaultOnboardingPolicy } from '../src/config/index.js';
import type { Invoice, Sme } from '../src/domain/types.js';
import { analyseStatement, parseAmount, parseStatementCsv } from '../src/lib/bank-statement.js';
import { reviewCompany } from '../src/modules/credit/company-review.js';

const TODAY = '2026-11-26';
const sme: Sme = { id: 's', legalName: 'Sinai Foods SAE', taxRegistrationNo: '512345678', status: 'in_review', etaOnboardedOn: '2024-06-01', kycStatus: 'pending', createdAt: TODAY };
const monthly = (each: number): Invoice[] => Array.from({ length: 12 }, (_, m) => ({
  id: `i${m}`, smeId: 's', etaUuid: `u${m}`, docType: 'I', etaStatus: 'Valid', direction: 'receivable', counterpartyId: 'b',
  issuedAt: `${new Date(Date.parse(`${TODAY}T00:00:00Z`) - (m * 30 + 3) * 86_400_000).toISOString().slice(0, 10)}T09:00:00Z`,
  dueDate: '2027-01-01', dueDateSource: 'eta_payment_terms', totalPiastres: each * 100,
}));
const mm = (k: number) => String(k + 6).padStart(2, '0');
const statement = `Date,Description,Debit,Credit,Balance
01/06/2026,Opening,,,"250,000.00"
${Array.from({ length: 6 }, (_, k) => `15/${mm(k)}/2026,Collections Delta Hypermarkets,,"900,000.00","1,150,000.00"\n25/${mm(k)}/2026,Salaries,"700,000.00",,"450,000.00"`).join('\n')}
`;
const clean = { provider: 'mock', providerRef: 'r', found: true, score: 720, band: 'A' as const,
  summary: { activeFacilitiesPiastres: 0, overdueAccounts: 0, worstDaysPastDue: 0, returnedCheques12m: 0, writtenOff: false, inquiries6m: 1 } };
const base = { sme, invoices: monthly(1_000_000), pdfStatements: 0, ownersPep: false, payoutVerified: true, today: TODAY, credit: defaultCreditPolicy, onboarding: defaultOnboardingPolicy };

describe('bank statements', () => {
  it('reads amounts exactly, in English or Arabic digits', () => {
    expect(parseAmount('1,234.5')).toBe(123_450);
    expect(parseAmount('(1,000.00)')).toBe(-100_000);
    expect(parseAmount('١٬٢٣٤٫٥٠')).toBe(123_450);
    expect(parseAmount('')).toBe(0);
    expect(() => parseAmount('12.345')).toThrow(/unreadable amount/);
  });

  it('summarises inflows, balances and returned cheques; Arabic headers work', () => {
    const a = analyseStatement(parseStatementCsv(statement));
    expect(a).toMatchObject({ monthsCovered: 6, avgMonthlyInflowPiastres: 90_000_000, returnedCheques: 0, monthsWithNegativeBalance: 0 });
    const ar = analyseStatement(parseStatementCsv('التاريخ,البيان,مدين,دائن,الرصيد\n2026-10-01,شيك مرتجع,500,,-500\n2026-10-02,تحصيل,,1000,500\n'));
    expect(ar).toMatchObject({ returnedCheques: 1, monthsWithNegativeBalance: 1, minBalancePiastres: -50_000 });
    expect(() => parseStatementCsv('Date,Amount\n2026-01-01,5')).toThrow(/Missing a "debit" column/);
  });
});

describe('company credit review', () => {
  it('approves a clean company with a limit of 25% of turnover', () => {
    const r = reviewCompany({ ...base, bureau: clean, bank: analyseStatement(parseStatementCsv(statement)) });
    expect(r.recommendation).toBe('approve');
    expect(r.hardStops).toEqual([]);
    expect(r.ruleLimitPiastres).toBe(3_000_000 * 100);                 // 12m × 1m = 12m; 25% = 3m
    expect(r.sellerGrade).toMatch(/[AB]/);
    expect(r.inputs).toMatchObject({ bank: { inflowCoverage: 0.9 }, bureau: { score: 720 } });
  });

  it('stops at a written-off account, 90+ days late or returned cheques, and flags weak signs', () => {
    expect(reviewCompany({ ...base, bureau: { ...clean, summary: { ...clean.summary, writtenOff: true } } }).hardStops.join()).toMatch(/written-off/);
    expect(reviewCompany({ ...base, bureau: { ...clean, summary: { ...clean.summary, worstDaysPastDue: 120 } } }).hardStops.join()).toMatch(/120 days past due/);
    const thin = reviewCompany({ ...base, bureau: { ...clean, found: false, score: undefined, band: undefined }, ownersPep: true, payoutVerified: false });
    expect(thin.recommendation).toBe('approve');
    expect(thin.flags.join(' | ')).toMatch(/thin file.*politically exposed.*test transfer/);
    const lowInflow = analyseStatement(parseStatementCsv('Date,Description,Debit,Credit,Balance\n2026-10-01,In,,100000,100000\n'));
    expect(reviewCompany({ ...base, bureau: clean, bank: lowInflow }).flags.join()).toMatch(/Bank inflows are 10% of ETA turnover.*1 month/);
  });
});
