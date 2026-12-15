// Credit bureau boundary: I-Score (the Egyptian Credit Bureau). Tadfuq pulls a
// company report on each SME at its credit review and a band for each buyer.
// Membership, the report format and the consent wording come from the I-Score
// contract (open decision: membership route). Until then, the mock below.

import type { BureauSummary } from '../domain/types.js';

export interface BureauSubject { taxNo: string; legalName: string; commercialRegistryNo?: string }

export interface BureauResult {
  provider: string;
  providerRef: string;
  found: boolean;                   // false: no file at the bureau (thin file)
  score?: number;                   // I-Score company score
  band?: 'A' | 'B' | 'C' | 'D' | 'E';
  summary: BureauSummary;
}

export interface CreditBureau {
  companyReport(subject: BureauSubject): Promise<BureauResult>;
}

/**
 * Deterministic test bureau. Special tax numbers:
 *   …9990 written off, …9991 90+ days past due, …9992 three returned cheques,
 *   …9993 no file; anything else is a clean file whose score depends on the last digit.
 */
export class MockBureau implements CreditBureau {
  readonly calls: BureauSubject[] = [];
  async companyReport(s: BureauSubject): Promise<BureauResult> {
    this.calls.push(s);
    const clean: BureauSummary = { activeFacilitiesPiastres: 0, overdueAccounts: 0, worstDaysPastDue: 0, returnedCheques12m: 0, writtenOff: false, inquiries6m: 1 };
    const ref = `mock-iscore-${s.taxNo}-${this.calls.length}`;
    const tail = s.taxNo.slice(-4);
    if (tail === '9993') return { provider: 'mock-iscore', providerRef: ref, found: false, summary: clean };
    if (tail === '9990') return { provider: 'mock-iscore', providerRef: ref, found: true, score: 410, band: 'E', summary: { ...clean, writtenOff: true, overdueAccounts: 2, worstDaysPastDue: 360 } };
    if (tail === '9991') return { provider: 'mock-iscore', providerRef: ref, found: true, score: 480, band: 'D', summary: { ...clean, overdueAccounts: 1, worstDaysPastDue: 120 } };
    if (tail === '9992') return { provider: 'mock-iscore', providerRef: ref, found: true, score: 560, band: 'C', summary: { ...clean, returnedCheques12m: 3 } };
    const d = Number(s.taxNo.at(-1) ?? 5);
    const score = 560 + d * 25;                        // 560–785
    const band = score >= 720 ? 'A' : score >= 660 ? 'B' : score >= 600 ? 'C' : 'D';
    return { provider: 'mock-iscore', providerRef: ref, found: true, score, band, summary: { ...clean, activeFacilitiesPiastres: d * 50_000_000 } };
  }
}
