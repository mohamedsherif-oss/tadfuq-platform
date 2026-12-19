// General ledger boundary: Odoo Enterprise, self-hosted in Egypt.
//
// Tadfuq's factoring ledger (request_ledger) is the sub-ledger. Every day the API
// posts one summarised journal to Odoo, reads Odoo's balances back to reconcile,
// and raises Tadfuq's own tax invoices for its fees in Odoo, whose Egyptian ETA
// module (l10n_eg_edi_eta) signs and submits them to the ETA.
//
// Amounts are integer piastres everywhere in Tadfuq. Odoo's API takes decimals:
// the conversion happens here, at the boundary, with decimal strings.

import { amount, piastres } from './loan-core.js';

export interface JournalLine { accountCode: string; analytic?: string; label: string; debitPiastres: number; creditPiastres: number }
export interface JournalPosting { ref: string; date: string; journalCode: string; narration: string; lines: JournalLine[] }

export interface FeeInvoiceRequest {
  ref: string;                       // Tadfuq's reference; makes the call idempotent
  date: string;
  partner: { taxRegistrationNo: string; name: string; address?: string };
  lines: { label: string; labelAr: string; accountCode: string; amountPiastres: number; taxBps: number }[];
}

export interface AccountingSystem {
  /** Posts a balanced journal entry; a second call with the same ref returns the first entry. */
  postJournal(j: JournalPosting): Promise<{ moveId: string }>;
  /** Net balance (debit − credit, piastres) of each account code from posted entries up to `asOf`. */
  balances(asOf: string, accountCodes: string[]): Promise<Record<string, number>>;
  createFeeInvoice(inv: FeeInvoiceRequest): Promise<{ invoiceId: string; number: string }>;
  /** Where the invoice stands with the ETA (submitted by Odoo's ETA module). */
  invoiceStatus(invoiceId: string): Promise<{ state: 'draft' | 'posted' | 'cancel'; etaUuid?: string; etaStatus?: 'pending' | 'valid' | 'invalid' | 'rejected' }>;
  invoicePdf(invoiceId: string): Promise<Buffer>;
}

export class AccountingError extends Error {}

const assertBalanced = (j: JournalPosting) => {
  const d = j.lines.reduce((a, l) => a + l.debitPiastres, 0);
  const c = j.lines.reduce((a, l) => a + l.creditPiastres, 0);
  if (d !== c || d === 0) throw new AccountingError(`Journal ${j.ref} is not balanced (debit ${d}, credit ${c})`);
  for (const l of j.lines) {
    if (!Number.isInteger(l.debitPiastres) || !Number.isInteger(l.creditPiastres) || l.debitPiastres < 0 || l.creditPiastres < 0) throw new AccountingError(`Bad amount on ${l.accountCode}`);
  }
};

/** Tests and demos: an in-memory general ledger with the same behaviour. */
export class MockAccounting implements AccountingSystem {
  readonly moves: (JournalPosting & { moveId: string })[] = [];
  readonly invoices: (FeeInvoiceRequest & { invoiceId: string; number: string; etaUuid?: string })[] = [];
  failNext = false;

  async postJournal(j: JournalPosting) {
    if (this.failNext) { this.failNext = false; throw new AccountingError('Odoo is unreachable'); }
    assertBalanced(j);
    const found = this.moves.find((m) => m.ref === j.ref);
    if (found) return { moveId: found.moveId };
    const moveId = `MOVE-${this.moves.length + 1}`;
    this.moves.push({ ...structuredClone(j), moveId });
    return { moveId };
  }

  async balances(asOf: string, codes: string[]) {
    const out: Record<string, number> = Object.fromEntries(codes.map((c) => [c, 0]));
    for (const m of this.moves.filter((x) => x.date <= asOf)) {
      for (const l of m.lines) if (l.accountCode in out) out[l.accountCode] += l.debitPiastres - l.creditPiastres;
    }
    return out;
  }

  async createFeeInvoice(inv: FeeInvoiceRequest) {
    const found = this.invoices.find((x) => x.ref === inv.ref);
    if (found) return { invoiceId: found.invoiceId, number: found.number };
    const n = this.invoices.length + 1;
    const rec = { ...structuredClone(inv), invoiceId: `INV-${n}`, number: `TQ/${inv.date.slice(0, 4)}/${String(n).padStart(5, '0')}` };
    this.invoices.push(rec);
    return { invoiceId: rec.invoiceId, number: rec.number };
  }

  /** The mock ETA accepts each invoice the first time its status is asked for. */
  async invoiceStatus(invoiceId: string) {
    const inv = this.invoices.find((x) => x.invoiceId === invoiceId);
    if (!inv) return { state: 'cancel' as const };
    inv.etaUuid ??= `ETA-${invoiceId}-${inv.ref.slice(-6)}`;
    return { state: 'posted' as const, etaUuid: inv.etaUuid, etaStatus: 'valid' as const };
  }

  async invoicePdf(invoiceId: string) {
    const inv = this.invoices.find((x) => x.invoiceId === invoiceId);
    if (!inv) throw new AccountingError('No such invoice');
    return Buffer.from(`%PDF-1.4\n% Tadfuq fee invoice ${inv.number} (mock)\n%%EOF\n`);
  }
}

export interface OdooConfig {
  url: string;                       // e.g. https://erp.tadfuq.internal
  db: string;
  username: string;
  apiKey: string;                    // Odoo user API key (Preferences > Account Security)
  journalCode: string;               // miscellaneous journal for the daily summary, e.g. TQF
  salesJournalCode: string;          // customer invoices journal enabled for the ETA, e.g. INV
  /** Field on account.move that holds the ETA UUID. Check against the installed l10n_eg_edi_eta version. */
  etaUuidField?: string;
}

/**
 * Odoo adapter over JSON-RPC (`/jsonrpc`, `execute_kw`). Written for Odoo 17
 * Enterprise with the Egyptian localisation; field names to be confirmed on the
 * live instance before go-live.
 */
export class OdooAccounting implements AccountingSystem {
  private uid?: number;
  private ids = new Map<string, number>();
  constructor(private readonly cfg: OdooConfig, private readonly http: typeof fetch = fetch) {}

  async postJournal(j: JournalPosting) {
    assertBalanced(j);
    const [existing] = await this.kw<{ id: number }[]>('account.move', 'search_read', [[['ref', '=', j.ref]]], { fields: ['id'], limit: 1 });
    if (existing) return { moveId: String(existing.id) };
    const journalId = await this.idOf('account.journal', 'code', j.journalCode);
    const lines = [];
    for (const l of j.lines) {
      const line: Record<string, unknown> = {
        account_id: await this.idOf('account.account', 'code', l.accountCode), name: l.label,
        debit: amount(l.debitPiastres), credit: amount(l.creditPiastres),
      };
      if (l.analytic) line.analytic_distribution = { [String(await this.idOf('account.analytic.account', 'code', l.analytic))]: 100 };
      lines.push([0, 0, line]);
    }
    const id = await this.kw<number>('account.move', 'create', [{ move_type: 'entry', ref: j.ref, date: j.date, journal_id: journalId, narration: j.narration, line_ids: lines }]);
    await this.kw('account.move', 'action_post', [[id]]);
    return { moveId: String(id) };
  }

  async balances(asOf: string, codes: string[]) {
    const rows = await this.kw<{ account_id: [number, string]; balance: number | string }[]>('account.move.line', 'read_group',
      [[['account_id.code', 'in', codes], ['date', '<=', asOf], ['parent_state', '=', 'posted']], ['balance:sum'], ['account_id']], { lazy: false });
    const out: Record<string, number> = Object.fromEntries(codes.map((c) => [c, 0]));
    for (const r of rows) {
      const code = r.account_id[1].split(' ')[0];
      if (code in out) out[code] = piastres(typeof r.balance === 'number' ? r.balance.toFixed(2) : r.balance);
    }
    return out;
  }

  async createFeeInvoice(inv: FeeInvoiceRequest) {
    const [existing] = await this.kw<{ id: number; name: string }[]>('account.move', 'search_read', [[['ref', '=', inv.ref], ['move_type', '=', 'out_invoice']]], { fields: ['id', 'name'], limit: 1 });
    if (existing) return { invoiceId: String(existing.id), number: existing.name };
    const partnerId = await this.partner(inv.partner);
    const lines = [];
    for (const l of inv.lines) {
      const line: Record<string, unknown> = { name: `${l.label} / ${l.labelAr}`, quantity: 1, price_unit: amount(l.amountPiastres),
        account_id: await this.idOf('account.account', 'code', l.accountCode) };
      line.tax_ids = l.taxBps ? [[6, 0, [await this.taxId(l.taxBps)]]] : [[6, 0, []]];
      lines.push([0, 0, line]);
    }
    const id = await this.kw<number>('account.move', 'create', [{ move_type: 'out_invoice', ref: inv.ref, invoice_date: inv.date, partner_id: partnerId,
      journal_id: await this.idOf('account.journal', 'code', this.cfg.salesJournalCode), invoice_line_ids: lines }]);
    await this.kw('account.move', 'action_post', [[id]]);
    const [read] = await this.kw<{ name: string }[]>('account.move', 'read', [[id], ['name']]);
    return { invoiceId: String(id), number: read.name };
  }

  async invoiceStatus(invoiceId: string) {
    const f = this.cfg.etaUuidField ?? 'l10n_eg_uuid';
    const [r] = await this.kw<Record<string, unknown>[]>('account.move', 'read', [[Number(invoiceId)], ['state', f, 'edi_state']]);
    if (!r) return { state: 'cancel' as const };
    const edi = String(r.edi_state ?? '');
    return {
      state: r.state as 'draft' | 'posted' | 'cancel',
      etaUuid: (r[f] as string) || undefined,
      etaStatus: edi === 'sent' ? 'valid' as const : edi === 'to_send' ? 'pending' as const : edi === 'cancelled' ? 'rejected' as const : undefined,
    };
  }

  async invoicePdf(invoiceId: string) {
    const res = await this.http(`${this.cfg.url.replace(/\/$/, '')}/report/pdf/account.report_invoice/${encodeURIComponent(invoiceId)}`, {
      headers: { authorization: `Basic ${Buffer.from(`${this.cfg.username}:${this.cfg.apiKey}`).toString('base64')}` },
    });
    if (!res.ok) throw new AccountingError(`Odoo invoice PDF failed (HTTP ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  private async partner(p: FeeInvoiceRequest['partner']) {
    const [found] = await this.kw<{ id: number }[]>('res.partner', 'search_read', [[['vat', '=', p.taxRegistrationNo]]], { fields: ['id'], limit: 1 });
    if (found) return found.id;
    return this.kw<number>('res.partner', 'create', [{ name: p.name, vat: p.taxRegistrationNo, is_company: true, street: p.address ?? false }]);
  }

  private async taxId(bps: number) {
    const key = `tax:${bps}`;
    if (!this.ids.has(key)) {
      const [t] = await this.kw<{ id: number }[]>('account.tax', 'search_read', [[['type_tax_use', '=', 'sale'], ['amount', '=', bps / 100], ['amount_type', '=', 'percent']]], { fields: ['id'], limit: 1 });
      if (!t) throw new AccountingError(`No ${bps / 100}% sales tax set up in Odoo`);
      this.ids.set(key, t.id);
    }
    return this.ids.get(key)!;
  }

  private async idOf(model: string, field: string, value: string) {
    const key = `${model}:${value}`;
    if (!this.ids.has(key)) {
      const [r] = await this.kw<{ id: number }[]>(model, 'search_read', [[[field, '=', value]]], { fields: ['id'], limit: 1 });
      if (!r) throw new AccountingError(`Odoo has no ${model} with ${field} ${value}`);
      this.ids.set(key, r.id);
    }
    return this.ids.get(key)!;
  }

  private async rpc<T>(service: string, method: string, args: unknown[]): Promise<T> {
    const res = await this.http(`${this.cfg.url.replace(/\/$/, '')}/jsonrpc`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'call', id: Date.now(), params: { service, method, args } }),
    });
    const data = await res.json().catch(() => undefined) as { result?: T; error?: { message?: string; data?: { message?: string } } } | undefined;
    if (!res.ok || !data || data.error) throw new AccountingError(`Odoo ${service}.${method} failed: ${data?.error?.data?.message ?? data?.error?.message ?? `HTTP ${res.status}`}`);
    return data.result as T;
  }

  private async kw<T>(model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}): Promise<T> {
    this.uid ??= await this.rpc<number>('common', 'authenticate', [this.cfg.db, this.cfg.username, this.cfg.apiKey, {}]);
    if (!this.uid) throw new AccountingError('Odoo sign-in failed');
    return this.rpc<T>('object', 'execute_kw', [this.cfg.db, this.uid, this.cfg.apiKey, model, method, args, kwargs]);
  }
}
