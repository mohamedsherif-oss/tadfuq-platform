import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  api, type Assessment, type FactoringRequest, type Forecast, type Invoice, type Meta, type Sme, type Supplier,
  type SupplierFinanceQuote, type SupplierPayment,
} from './api';

/** Demo assumptions. In production the opening balance comes from the SME's bank feed. */
export const ASSUMPTIONS = {
  openingBalance: 150_000,
  minBuffer: 50_000,
  salaries: 160_000,
  salaryDay: 25,
  payLaterDays: 45,           // supplier finance: repay this many days after the bill's due date
};

export interface PortalData {
  meta: Meta;
  sme: Sme;
  invoices: Invoice[];
  assessments: Record<string, Assessment>;     // latest quote per open receivable
  requests: FactoringRequest[];
  suppliers: Supplier[];
  payments: SupplierPayment[];
  supplierQuotes: Record<string, SupplierFinanceQuote | null>;   // by bill etaUuid
  forecast?: Forecast;
  forecastError?: boolean;
}

interface DataCtx {
  data?: PortalData;
  error?: string;
  refresh: () => Promise<void>;
}

const Ctx = createContext<DataCtx>({ refresh: async () => {} });
export const useData = () => useContext(Ctx);

export const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export const isOpenReceivable = (i: Invoice) => i.direction === 'receivable' && i.docType === 'I' && i.etaStatus === 'Valid' && !i.paidAt;
export const isOpenPayable = (i: Invoice) => i.direction === 'payable' && i.docType === 'I' && i.etaStatus === 'Valid' && !i.paidAt;
export const isActiveFinancing = (i: Invoice) => Boolean(i.financing && ['accepted', 'disbursed', 'settled'].includes(i.financing.status));

export function DataProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<PortalData>();
  const [error, setError] = useState<string>();
  // Quotes are real credit assessments (stored and audited), so only re-run them when the set of invoices changes.
  const quoteCache = useRef<{ key: string; value: Record<string, Assessment> }>({ key: '', value: {} });
  const supplierCache = useRef<{ key: string; value: Record<string, SupplierFinanceQuote | null> }>({ key: '', value: {} });

  const refresh = useCallback(async () => {
    try {
      const [meta, smes] = await Promise.all([api.meta(), api.smes()]);
      const sme = smes[0];
      if (!sme) throw new Error('No SME on the platform');
      const [invoices, requests, suppliers, payments] = await Promise.all([
        api.invoices(sme.id), api.requests(sme.id), api.suppliers(sme.id), api.supplierPayments(sme.id),
      ]);

      const quotable = invoices.filter((i) => isOpenReceivable(i) && !isActiveFinancing(i)).map((i) => i.id).sort();
      const qKey = `${sme.id}:${quotable.join(',')}`;
      if (quoteCache.current.key !== qKey) {
        const list = quotable.length ? await api.quote(sme.id, quotable) : [];
        quoteCache.current = { key: qKey, value: Object.fromEntries(list.map((a) => [a.invoiceId, a])) };
      }

      const supplier = suppliers.find((s) => s.verification === 'verified' && s.screening === 'clear');
      const bills = invoices.filter((i) => isOpenPayable(i) && !payments.some((p) => p.etaInvoiceUuid === i.etaUuid));
      const sKey = `${sme.id}:${bills.map((b) => b.etaUuid).join(',')}:${supplier?.id}`;
      if (supplierCache.current.key !== sKey) {
        const entries = await Promise.all(bills.map(async (b) => {
          if (!supplier) return [b.etaUuid, null] as const;
          try {
            const q = await api.quoteSupplierFinance(sme.id, { supplierId: supplier.id, amount: b.netAmount, etaInvoiceUuid: b.etaUuid, repaymentDate: addDays(b.dueDate, ASSUMPTIONS.payLaterDays) });
            return [b.etaUuid, q] as const;
          } catch { return [b.etaUuid, null] as const; }
        }));
        supplierCache.current = { key: sKey, value: Object.fromEntries(entries) };
      }

      let forecast: Forecast | undefined;
      let forecastError = false;
      try {
        forecast = await api.forecast(sme.id, {
          openingBalance: ASSUMPTIONS.openingBalance, minBuffer: ASSUMPTIONS.minBuffer,
          recurringOutflows: [{ name: 'Salaries', amount: ASSUMPTIONS.salaries, day_of_month: ASSUMPTIONS.salaryDay }],
        });
      } catch { forecastError = true; }

      setData({
        meta, sme, invoices, requests, suppliers, payments, forecast, forecastError,
        assessments: quoteCache.current.value, supplierQuotes: supplierCache.current.value,
      });
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const value = useMemo(() => ({ data, error, refresh }), [data, error, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

