// Client for the Python cash-flow forecasting service (services/forecast).

export interface ForecastItem { id: string; counterparty: string; amount: number; due_date: string }
export interface PaymentHistoryItem { counterparty: string; due_date: string; paid_date: string | null }
export interface RecurringOutflow { name: string; amount: number; day_of_month: number }

export interface ForecastRequest {
  as_of: string;
  opening_balance: number;
  horizon_days: number;
  min_buffer: number;
  receivables: ForecastItem[];
  payables: ForecastItem[];
  /** Known inflows that land on their date, with no buyer delay (e.g. a factoring payout). */
  scheduled_inflows?: ForecastItem[];
  history: PaymentHistoryItem[];
  recurring_outflows: RecurringOutflow[];
}

export interface ForecastResponse {
  model_version: string;
  daily: { date: string; p10: number; p50: number; p90: number }[];
  gaps: { start: string; end: string; lowest_p50: number; shortfall: number; probability: number }[];
  financing_candidates: { receivable_id: string; amount: number; covers_gap_starting: string }[];
  buyer_delays: { counterparty: string; median_days_late: number; samples: number }[];
}

export interface ForecastClient { forecast(req: ForecastRequest): Promise<ForecastResponse> }

export class HttpForecastClient implements ForecastClient {
  constructor(private readonly baseUrl: string, private readonly fetchImpl: typeof fetch = fetch) {}
  async forecast(req: ForecastRequest): Promise<ForecastResponse> {
    const res = await this.fetchImpl(`${this.baseUrl}/forecast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw new Error(`Forecast service failed: HTTP ${res.status}`);
    return (await res.json()) as ForecastResponse;
  }
}
