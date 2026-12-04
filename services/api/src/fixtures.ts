// Demo data: a fictional SME, its buyers and a supplier, with a year of ETA
// documents. Dates are relative to "today" so the demo always looks current.
// All names are invented.

import type { EtaDocumentSummary } from './adapters/eta.js';
import { addDays } from './lib/dates.js';

export const DEMO = {
  sme: { taxRegistrationNo: '200000001', legalName: 'Nile Snacks Co. (demo)' },
  buyers: {
    hyper: { taxRegistrationNo: '300000001', legalName: 'Delta Hypermarkets (demo)', iscoreBand: 'A' as const },
    chain: { taxRegistrationNo: '300000002', legalName: 'Cairo Retail Chain (demo)', iscoreBand: 'B' as const },
    kiosk: { taxRegistrationNo: '300000003', legalName: 'Kiosk Distributors (demo)' },
  },
  supplier: { taxRegistrationNo: '400000001', legalName: 'Packaging Supplies (demo)' },
};

/** Demo invoices the mock FRA registry treats specially. */
export const REGISTRY_ELSEWHERE = 'INV-2026-108';
export const REGISTRY_MISSING = 'INV-2026-109';

export interface DemoPayment { internalId: string; paidAt: string; total: number; payerName: string }
export interface DemoData { docs: EtaDocumentSummary[]; payments: DemoPayment[] }

/**
 * A year of documents for one taxpayer. `sme` defaults to the demo company; any
 * other company that registers in demo mode gets the same trading pattern under
 * its own name and tax number, so the full journey can be shown live.
 */
export function demoData(today: string, sme: { taxRegistrationNo: string; legalName: string } = DEMO.sme): DemoData {
  const docs: EtaDocumentSummary[] = [];
  const payments: DemoData['payments'] = [];
  const prefix = sme.taxRegistrationNo === DEMO.sme.taxRegistrationNo ? 'demo' : `demo-${sme.taxRegistrationNo}`;
  let n = 0;

  const sale = (buyer: { taxRegistrationNo: string; legalName: string }, issuedOffset: number, total: number, terms: number, internalId?: string): EtaDocumentSummary => {
    const doc: EtaDocumentSummary = {
      uuid: `${prefix}-${String(++n).padStart(4, '0')}`, internalId: internalId ?? `INV-${n}`, typeName: 'I', status: 'Valid',
      issuerId: sme.taxRegistrationNo, issuerName: sme.legalName, receiverId: buyer.taxRegistrationNo, receiverName: buyer.legalName,
      dateTimeIssued: `${addDays(today, issuedOffset)}T10:00:00Z`, total, paymentTermsDays: terms,
    };
    docs.push(doc);
    return doc;
  };

  // A year of paid history: the hypermarket pays ~3 days late, the chain ~20, the kiosk is erratic.
  for (let m = 0; m < 8; m++) {
    const d = sale(DEMO.buyers.hyper, -330 + m * 30, 380_000 + m * 10_000, 60);
    payments.push({ internalId: d.internalId!, paidAt: addDays(today, -330 + m * 30 + 63), total: d.total, payerName: d.receiverName });
  }
  for (let m = 0; m < 6; m++) {
    const d = sale(DEMO.buyers.chain, -320 + m * 35, 250_000, 90);
    payments.push({ internalId: d.internalId!, paidAt: addDays(today, -320 + m * 35 + 110), total: d.total, payerName: d.receiverName });
  }
  const k1 = sale(DEMO.buyers.kiosk, -200, 60_000, 30);
  payments.push({ internalId: k1.internalId!, paidAt: addDays(today, -200 + 75), total: k1.total, payerName: k1.receiverName });
  sale(DEMO.buyers.kiosk, -110, 70_000, 30);                     // still unpaid: ~80 days overdue

  // Open receivables to finance.
  sale(DEMO.buyers.hyper, -20, 450_000, 60, 'INV-2026-101');
  sale(DEMO.buyers.chain, -10, 300_000, 90, 'INV-2026-102');
  sale(DEMO.buyers.kiosk, -5, 80_000, 30, 'INV-2026-103');
  // More open invoices, each showing a reason an invoice can or can't be financed.
  sale(DEMO.buyers.hyper, -3, 220_000, 45, 'INV-2026-104');
  sale(DEMO.buyers.chain, -1, 95_000, 60, 'INV-2026-105');
  sale(DEMO.buyers.kiosk, -4, 8_500, 30, 'INV-2026-106');        // below the EGP 10,000 minimum
  sale(DEMO.buyers.chain, -2, 180_000, 150, 'INV-2026-107');     // due in more than 120 days
  sale(DEMO.buyers.hyper, -8, 140_000, 60, 'INV-2026-108');      // financed elsewhere (FRA registry)
  sale(DEMO.buyers.hyper, -1, 160_000, 60, 'INV-2026-109');      // not on the FRA registry yet
  docs.push({
    uuid: `${prefix}-cn-1`, internalId: 'CN-2026-001', typeName: 'C', status: 'Valid',
    issuerId: sme.taxRegistrationNo, issuerName: sme.legalName, receiverId: DEMO.buyers.hyper.taxRegistrationNo,
    receiverName: DEMO.buyers.hyper.legalName, dateTimeIssued: `${addDays(today, -6)}T10:00:00Z`, total: 20_000,
    referencesUuid: docs.find((d) => d.internalId === 'INV-2026-101')!.uuid,
  });

  // Supplier invoices to the SME (payables).
  const supplierInvoice = (id: string, offset: number, total: number, terms: number) => docs.push({
    uuid: `${prefix}-${id}`, internalId: id, typeName: 'I', status: 'Valid',
    issuerId: DEMO.supplier.taxRegistrationNo, issuerName: DEMO.supplier.legalName,
    receiverId: sme.taxRegistrationNo, receiverName: sme.legalName,
    dateTimeIssued: `${addDays(today, offset)}T09:00:00Z`, total, paymentTermsDays: terms,
  });
  supplierInvoice('SUP-2026-501', -15, 250_000, 30);
  supplierInvoice('SUP-2026-502', -2, 120_000, 45);

  return { docs, payments };
}
