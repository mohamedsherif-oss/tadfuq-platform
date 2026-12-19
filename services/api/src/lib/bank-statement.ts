/**
 * Bank statement analysis from a CSV export (most Egyptian banks export CSV or
 * Excel saved as CSV). Columns, in English or Arabic headers:
 *   date | description | debit | credit | balance
 *   التاريخ | البيان | مدين | دائن | الرصيد
 * Amounts are parsed as exact decimals into piastres: no floating point.
 * PDF statements are kept as documents and read by the credit officer.
 */

export interface StatementLine { date: string; description: string; debitPiastres: number; creditPiastres: number; balancePiastres?: number }

export interface StatementAnalysis {
  lines: number;
  from: string;
  to: string;
  monthsCovered: number;
  totalInflowPiastres: number;
  avgMonthlyInflowPiastres: number;
  avgMonthEndBalancePiastres?: number;
  minBalancePiastres?: number;
  returnedCheques: number;           // returned / bounced cheques (incoming or outgoing)
  monthsWithNegativeBalance: number;
}

const HEADERS: Record<string, keyof StatementLine | 'skip'> = {
  date: 'date', 'value date': 'date', 'transaction date': 'date', 'التاريخ': 'date',
  description: 'description', narrative: 'description', details: 'description', 'البيان': 'description', 'الوصف': 'description',
  debit: 'debitPiastres', withdrawal: 'debitPiastres', 'مدين': 'debitPiastres',
  credit: 'creditPiastres', deposit: 'creditPiastres', 'دائن': 'creditPiastres',
  balance: 'balancePiastres', 'الرصيد': 'balancePiastres',
};
const RETURNED = /(returned|bounced|unpaid|rtn)\s*(chq|cheque|check)|(chq|cheque|check)\s*(returned|bounced|unpaid)|شيك\s*مرتجع|ارتجاع\s*شيك|شيكات\s*مرتجعة/i;

export class StatementFormatError extends Error {}

export function parseStatementCsv(text: string): StatementLine[] {
  const rows = splitCsv(text.replace(/^﻿/, ''));
  if (rows.length < 2) throw new StatementFormatError('The statement has no transactions');
  const cols = rows[0].map((h) => HEADERS[h.trim().toLowerCase()] ?? HEADERS[h.trim()] ?? 'skip');
  for (const need of ['date', 'debitPiastres', 'creditPiastres'] as const) {
    if (!cols.includes(need)) throw new StatementFormatError(`Missing a "${need.replace('Piastres', '')}" column`);
  }
  return rows.slice(1).filter((r) => r.some((c) => c.trim())).map((r, i) => {
    const get = (k: keyof StatementLine) => r[cols.indexOf(k)]?.trim() ?? '';
    const date = toIsoDate(get('date'));
    if (!date) throw new StatementFormatError(`Line ${i + 2}: unreadable date "${get('date')}"`);
    const bal = cols.includes('balancePiastres') ? get('balancePiastres') : '';
    return {
      date, description: get('description'),
      debitPiastres: Math.abs(parseAmount(get('debitPiastres'), i + 2)),
      creditPiastres: Math.abs(parseAmount(get('creditPiastres'), i + 2)),
      balancePiastres: bal ? parseAmount(bal, i + 2) : undefined,
    };
  });
}

export function analyseStatement(lines: StatementLine[]): StatementAnalysis {
  if (!lines.length) throw new StatementFormatError('The statement has no transactions');
  const sorted = [...lines].sort((a, b) => a.date.localeCompare(b.date));
  const months = new Map<string, { inflow: number; endBalance?: number; negative: boolean }>();
  let minBalance: number | undefined;
  for (const l of sorted) {
    const m = months.get(l.date.slice(0, 7)) ?? { inflow: 0, negative: false };
    m.inflow += l.creditPiastres;
    if (l.balancePiastres !== undefined) {
      m.endBalance = l.balancePiastres;
      if (l.balancePiastres < 0) m.negative = true;
      minBalance = minBalance === undefined ? l.balancePiastres : Math.min(minBalance, l.balancePiastres);
    }
    months.set(l.date.slice(0, 7), m);
  }
  const ms = [...months.values()];
  const totalInflow = ms.reduce((a, m) => a + m.inflow, 0);
  const balances = ms.map((m) => m.endBalance).filter((b): b is number => b !== undefined);
  return {
    lines: lines.length,
    from: sorted[0].date,
    to: sorted.at(-1)!.date,
    monthsCovered: months.size,
    totalInflowPiastres: totalInflow,
    avgMonthlyInflowPiastres: Math.round(totalInflow / months.size),
    avgMonthEndBalancePiastres: balances.length ? Math.round(balances.reduce((a, b) => a + b, 0) / balances.length) : undefined,
    minBalancePiastres: minBalance,
    returnedCheques: lines.filter((l) => RETURNED.test(l.description)).length,
    monthsWithNegativeBalance: ms.filter((m) => m.negative).length,
  };
}

/** Combines several statements (accounts or periods) into one view. */
export function combineAnalyses(list: StatementAnalysis[]): StatementAnalysis | undefined {
  if (!list.length) return undefined;
  const from = list.map((a) => a.from).sort()[0];
  const to = list.map((a) => a.to).sort().at(-1)!;
  const monthsCovered = Math.max(...list.map((a) => a.monthsCovered));
  const total = list.reduce((s, a) => s + a.totalInflowPiastres, 0);
  const bal = list.map((a) => a.avgMonthEndBalancePiastres).filter((b): b is number => b !== undefined);
  const mins = list.map((a) => a.minBalancePiastres).filter((b): b is number => b !== undefined);
  return {
    lines: list.reduce((s, a) => s + a.lines, 0), from, to, monthsCovered,
    totalInflowPiastres: total, avgMonthlyInflowPiastres: Math.round(total / monthsCovered),
    avgMonthEndBalancePiastres: bal.length ? bal.reduce((a, b) => a + b, 0) : undefined,
    minBalancePiastres: mins.length ? Math.min(...mins) : undefined,
    returnedCheques: list.reduce((s, a) => s + a.returnedCheques, 0),
    monthsWithNegativeBalance: Math.max(...list.map((a) => a.monthsWithNegativeBalance)),
  };
}

/** "1,234.50", "(1,234.50)", "-1234.5", "١٢٣٤٫٥٠" → piastres. Empty → 0. */
export function parseAmount(raw: string, line = 0): number {
  let s = raw.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/٫/g, '.').replace(/[,\s٬]|EGP|ج\.م/gi, '');
  if (!s) return 0;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (s.endsWith('-')) { neg = !neg; s = s.slice(0, -1); }
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new StatementFormatError(`Line ${line}: unreadable amount "${raw}"`);
  const v = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return neg ? -v : v;
}

function toIsoDate(s: string): string | undefined {
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);         // Egyptian banks: day first
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return undefined;
}

function splitCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',' || c === ';') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
