// E-signature boundary: an FRA-registered e-signature provider (Valify or
// Digified, FRA Decree 140). The provider sends the signer a one-time code,
// binds the signature to the document hash and returns evidence Tadfuq keeps.

export interface SignRequest { signerId: string; signerPhone: string; signerName: string; documentHash: string; title: string }
export interface SignSession { sessionId: string; expiresAt: string }
export interface SignatureEvidence { signatureRef: string; signedAt: string; documentHash: string }

export class SignatureError extends Error {
  constructor(readonly code: 'wrong_code' | 'expired' | 'locked', message: string) { super(message); }
}

export interface ESignatureProvider {
  start(req: SignRequest): Promise<SignSession>;
  complete(sessionId: string, code: string): Promise<SignatureEvidence>;
}

/** Tests and demos: the code is kept in memory (lastCode) instead of being texted. */
export class MockESignature implements ESignatureProvider {
  private sessions = new Map<string, SignRequest & { code: string; attempts: number; expiresAt: number; done?: SignatureEvidence }>();
  lastCode?: string;
  async start(req: SignRequest) {
    const sessionId = `mock-sign-${this.sessions.size + 1}-${req.documentHash.slice(0, 8)}`;
    const code = String(100_000 + Math.floor(Math.random() * 900_000));
    this.sessions.set(sessionId, { ...req, code, attempts: 0, expiresAt: Date.now() + 10 * 60_000 });
    this.lastCode = code;
    return { sessionId, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  }
  async complete(sessionId: string, code: string) {
    const s = this.sessions.get(sessionId);
    if (!s || s.expiresAt < Date.now()) throw new SignatureError('expired', 'The signing session has expired. Start again');
    if (s.done) return s.done;
    if (s.attempts >= 5) throw new SignatureError('locked', 'Too many wrong codes. Start again');
    if (code !== s.code) { s.attempts++; throw new SignatureError('wrong_code', 'Wrong signing code'); }
    s.done = { signatureRef: `${sessionId}-sig`, signedAt: new Date().toISOString(), documentHash: s.documentHash };
    return s.done;
  }
}
