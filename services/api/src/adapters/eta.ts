// Egyptian Tax Authority (ETA) e-invoicing connector.
//
// Access model: each SME registers Tadfuq as an ERP/system on its ETA taxpayer
// profile and grants API credentials (client ID + secret). Tadfuq then reads the
// SME's documents with those credentials. Whether the ETA allows a licensed
// factor to hold such read access at scale is an open legal question; until it
// is confirmed, the same client can be pointed at the SME's own ERP export.
//
// Endpoint shapes follow the ETA SDK (https://sdk.invoicing.eta.gov.eg). Verify
// field names against the current SDK version before going live.

export interface EtaCredentials { clientId: string; clientSecret: string }

/** A document as returned by the ETA "recent documents" / search endpoints. */
export interface EtaDocumentSummary {
  uuid: string;
  internalId?: string;
  typeName: 'I' | 'C' | 'D';
  status: 'Valid' | 'Invalid' | 'Cancelled' | 'Rejected' | 'Submitted';
  issuerId: string;
  issuerName: string;
  receiverId: string;
  receiverName: string;
  dateTimeIssued: string;
  total: number;                        // EGP, as the ETA returns it
  /** Optional: payment terms in days, when the raw document carries them. */
  paymentTermsDays?: number;
  /** For credit/debit notes: UUID of the invoice they adjust. */
  referencesUuid?: string;
}

export interface EtaClient {
  listDocuments(creds: EtaCredentials, opts: { from: string; to: string }): Promise<EtaDocumentSummary[]>;
}

/** Live client against the ETA identity service and invoicing API. */
export class HttpEtaClient implements EtaClient {
  private tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private readonly identityBaseUrl: string,
    private readonly apiBaseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async token(creds: EtaCredentials): Promise<string> {
    const cached = this.tokens.get(creds.clientId);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const res = await this.fetchImpl(`${this.identityBaseUrl}/connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        scope: 'InvoicingAPI',
      }),
    });
    if (!res.ok) throw new Error(`ETA login failed: HTTP ${res.status}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.tokens.set(creds.clientId, { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 });
    return body.access_token;
  }

  async listDocuments(creds: EtaCredentials, opts: { from: string; to: string }): Promise<EtaDocumentSummary[]> {
    const token = await this.token(creds);
    const out: EtaDocumentSummary[] = [];
    let continuationToken: string | undefined;
    // The search endpoint pages with a continuation token; cap pages defensively.
    for (let page = 0; page < 200; page++) {
      const url = new URL(`${this.apiBaseUrl}/api/v1.0/documents/search`);
      url.searchParams.set('submissionDateFrom', `${opts.from}T00:00:00`);
      url.searchParams.set('submissionDateTo', `${opts.to}T23:59:59`);
      url.searchParams.set('pageSize', '100');
      if (continuationToken) url.searchParams.set('continuationToken', continuationToken);
      const res = await this.fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
      if (res.status === 429) { await new Promise((r) => setTimeout(r, 2_000)); page--; continue; }
      if (!res.ok) throw new Error(`ETA search failed: HTTP ${res.status}`);
      const body = (await res.json()) as {
        result: EtaDocumentSummary[];
        metadata?: { continuationToken?: string };
      };
      out.push(...body.result);
      continuationToken = body.metadata?.continuationToken;
      if (!continuationToken || continuationToken === 'EndofResultSet') break;
    }
    return out;
  }
}

/** Deterministic fake ETA for development, demos and tests. */
export class MockEtaClient implements EtaClient {
  private byClient = new Map<string, EtaDocumentSummary[]>();
  constructor(private readonly docs: EtaDocumentSummary[] = []) {}
  /** Documents returned for any credentials not registered below (the demo SME). */
  setDocuments(docs: EtaDocumentSummary[]) { this.docs.splice(0, this.docs.length, ...docs); }
  /** Documents for one taxpayer's credentials. Client id "invalid" fails the login. */
  setTaxpayer(clientId: string, docs: EtaDocumentSummary[]) { this.byClient.set(clientId, docs); }
  async listDocuments(creds: EtaCredentials, opts: { from: string; to: string }) {
    if (creds.clientId === 'invalid') throw new Error('ETA login failed: HTTP 400');
    const docs = this.byClient.get(creds.clientId) ?? this.docs;
    return docs.filter((d) => d.dateTimeIssued.slice(0, 10) >= opts.from && d.dateTimeIssued.slice(0, 10) <= opts.to);
  }
}

/**
 * Pilot stand-in for the ETA until Tadfuq has API access: each applicant gets 18 months of
 * plausible, deterministic e-invoices issued by its own tax number to four simulated buyers.
 * The applicant's credentials are accepted as given (client id "invalid" still fails).
 */
export class SimulatedEtaClient extends MockEtaClient {
  private taxpayers = new Map<string, { taxNo: string; name: string }>();
  constructor(private readonly today: () => string = () => new Date().toISOString().slice(0, 10)) { super(); }

  /** Called by onboarding before the first read, since a real ETA token already names its taxpayer. */
  simulateTaxpayer(creds: EtaCredentials, taxNo: string, legalName: string) {
    this.taxpayers.set(creds.clientId, { taxNo, name: legalName });
  }

  override async listDocuments(creds: EtaCredentials, opts: { from: string; to: string }) {
    if (creds.clientId === 'invalid') throw new Error('ETA login failed: HTTP 400');
    const tp = this.taxpayers.get(creds.clientId);
    if (!tp) return super.listDocuments(creds, opts);
    return simulatedDocuments(tp.taxNo, tp.name, this.today())
      .filter((d) => d.dateTimeIssued.slice(0, 10) >= opts.from && d.dateTimeIssued.slice(0, 10) <= opts.to);
  }
}

const SIM_BUYERS = [
  { id: '3', name: 'Delta Retail Group (simulated)', terms: 60, weight: 4 },
  { id: '5', name: 'Nile Distribution Co. (simulated)', terms: 90, weight: 3 },
  { id: '7', name: 'Cairo Hypermarkets (simulated)', terms: 45, weight: 2 },
  { id: '8', name: 'Alexandria Trading (simulated)', terms: 75, weight: 1 },
];

export function simulatedDocuments(taxNo: string, name: string, today: string): EtaDocumentSummary[] {
  let seed = [...taxNo].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  const rnd = () => { seed = (seed * 1_103_515_245 + 12_345) >>> 0; return seed / 2 ** 32; };
  const buyers = SIM_BUYERS.map((b) => ({ ...b, taxId: `${b.id}${taxNo.slice(1, 9).split('').reverse().join('')}` }));
  const out: EtaDocumentSummary[] = [];
  const end = new Date(`${today}T10:00:00Z`);
  let n = 0;
  for (let back = 540; back >= 1; back -= 2) {               // an invoice every other day for 18 months
    const day = new Date(end.getTime() - back * 86_400_000);
    const pick = rnd() * 10;
    let acc = 0; const b = buyers.find((x) => (acc += x.weight) > pick) ?? buyers[0];
    const total = Math.round((40_000 + rnd() * 160_000) / 10) * 10;
    const uuid = `SIM-${taxNo}-${String(++n).padStart(4, '0')}`;
    out.push({ uuid, internalId: `INV-${String(n).padStart(5, '0')}`, typeName: 'I', status: 'Valid', issuerId: taxNo, issuerName: name,
      receiverId: b.taxId, receiverName: b.name, dateTimeIssued: day.toISOString(), total, paymentTermsDays: b.terms });
    if (rnd() < 0.04) {
      out.push({ uuid: `${uuid}-C`, typeName: 'C', status: 'Valid', issuerId: taxNo, issuerName: name, receiverId: b.taxId, receiverName: b.name,
        dateTimeIssued: new Date(day.getTime() + 5 * 86_400_000).toISOString(), total: Math.round(total * 0.1), referencesUuid: uuid });
    }
  }
  return out;
}
