// FRA-registered e-signature provider (FRA Decision 140 of 2023). The provider
// texts a 6-digit signing code to the signatory's verified mobile; the code binds
// to the SHA-256 fingerprint of exactly the agreement shown on screen.

export interface EsignProvider {
  readonly name: string;
  /** Sends a signing code bound to the agreement fingerprint; returns a request reference. */
  requestCode(input: { mobile: string; agreementSha256: string; documentRef: string; lang: 'en' | 'ar' }): Promise<{ requestRef: string; devCode?: string }>;
  /** Checks the code; returns the signature reference on success. */
  sign(requestRef: string, code: string, agreementSha256: string): Promise<{ ok: boolean; signatureRef?: string; reason?: string }>;
}

export class MockEsignProvider implements EsignProvider {
  readonly name = 'mock-esign';
  private requests = new Map<string, { sha: string; code: string; expiresAt: number; attempts: number; sendText: (t: string) => Promise<unknown> }>();
  constructor(private readonly send: (mobile: string, text: string) => Promise<unknown>, private readonly text: (ref: string, code: string, lang: 'en' | 'ar') => string, private readonly fixedCode?: string) {}

  async requestCode(input: { mobile: string; agreementSha256: string; documentRef: string; lang: 'en' | 'ar' }) {
    const code = this.fixedCode ?? String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
    const requestRef = `ES-${input.documentRef}-${Date.now().toString(36).toUpperCase()}`;
    this.requests.set(requestRef, { sha: input.agreementSha256, code, expiresAt: Date.now() + 10 * 60_000, attempts: 0, sendText: (t) => this.send(input.mobile, t) });
    await this.send(input.mobile, this.text(input.documentRef, code, input.lang));
    return { requestRef, devCode: this.fixedCode ? code : undefined };
  }

  async sign(requestRef: string, code: string, agreementSha256: string) {
    const r = this.requests.get(requestRef);
    if (!r || r.expiresAt < Date.now()) return { ok: false, reason: 'The signing code has expired: ask for a new one' };
    if (r.attempts >= 5) return { ok: false, reason: 'Too many wrong codes: ask for a new one' };
    if (r.sha !== agreementSha256) return { ok: false, reason: 'The agreement changed: review it again' };
    if (r.code !== code.trim()) { r.attempts++; return { ok: false, reason: `Wrong code: ${5 - r.attempts} tries left` }; }
    this.requests.delete(requestRef);
    return { ok: true, signatureRef: `SIG-${agreementSha256.slice(0, 12).toUpperCase()}` };
  }
}
