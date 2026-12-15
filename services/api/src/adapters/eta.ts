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
