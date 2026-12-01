import { createHash } from 'node:crypto';
import type { EkycProvider } from '../../adapters/ekyc.js';
import type { KycSession, Sme } from '../../domain/types.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { maskNationalId, parseNationalId } from '../../lib/national-id.js';
import type { Store } from '../../repositories/store.js';
import type { SmeService } from '../smes/sme-service.js';

const MAX_IMAGE_BYTES = 6_000_000;

/** e-KYC of the SME's legal representative: national ID (both sides) + live selfie. */
export class EkycService {
  constructor(private readonly store: Store, private readonly provider: EkycProvider, private readonly smes: SmeService) {}

  async start(sme: Sme, input: { fullName: string; nationalIdNo: string; userId?: string }, actor: string): Promise<KycSession> {
    if (sme.kycStatus === 'verified') throw conflict('Identity is already verified');
    const recent = (sme.kycAttempts ?? []).filter((t) => Date.now() - Date.parse(t) < 24 * 3_600_000);
    if (recent.length >= 3) throw new AppError(429, 'kyc_attempts', 'You have used the 3 attempts allowed in 24 hours: try again tomorrow or call Tadfuq');
    const nationalIdNo = input.nationalIdNo.replace(/\s+/g, '');
    if (!parseNationalId(nationalIdNo)) throw unprocessable('Enter the 14-digit national ID number as printed on the card');
    const { providerRef } = await this.provider.startSession({ fullName: input.fullName, nationalIdNo });
    const session: KycSession = {
      id: this.store.newId(), smeId: sme.id, userId: input.userId, provider: this.provider.name, providerRef,
      nationalIdNo, status: 'started', documents: [], createdAt: new Date().toISOString(),
    };
    this.store.kycSessions.put(session);
    sme.kycAttempts = [...recent, new Date().toISOString()];
    this.store.smes.put(sme);
    this.store.audit.append({ actor, action: 'kyc.started', entity: 'kyc_session', entityId: session.id, details: { smeId: sme.id, provider: this.provider.name } });
    return session;
  }

  /** `image` is a data URL (data:image/jpeg;base64,...). Only its hash is kept. */
  async submitImage(sessionId: string, side: 'front' | 'back' | 'selfie', image: string, actor: string): Promise<KycSession> {
    const session = this.get(sessionId);
    if (session.status !== 'started') throw conflict(`Session is ${session.status}`);
    const m = image.match(/^data:(image\/[a-z]+);base64,(.+)$/);
    if (!m) throw unprocessable('Send the photo as a data URL');
    const data = Buffer.from(m[2], 'base64');
    if (data.length > MAX_IMAGE_BYTES) throw unprocessable('Photo is larger than 6 MB');
    const r = await this.provider.submitImage(session.providerRef, { side, mime: m[1], data });
    if (!r.accepted) throw unprocessable(r.reason ?? 'Photo was not accepted');
    session.documents = session.documents.filter((d) => d.side !== side);
    session.documents.push({ side, sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length, at: new Date().toISOString() });
    this.store.kycSessions.put(session);
    this.store.audit.append({ actor, action: 'kyc.image_submitted', entity: 'kyc_session', entityId: session.id, details: { side, bytes: data.length } });
    return session;
  }

  async complete(sessionId: string, actor: string): Promise<KycSession> {
    const session = this.get(sessionId);
    if (session.status !== 'started') throw conflict(`Session is ${session.status}`);
    const result = await this.provider.verify(session.providerRef);
    const id = parseNationalId(session.nationalIdNo)!;
    result.extracted = { ...result.extracted, dateOfBirth: id.dateOfBirth, gender: id.gender, governorate: id.governorate };
    const age = (Date.now() - Date.parse(id.dateOfBirth)) / (365.25 * 86_400_000);
    if (age < 21) {
      result.status = 'rejected';
      result.reasons.push('The legal representative must be at least 21 years old');
    }
    session.result = result;
    session.status = result.status;
    this.store.kycSessions.put(session);
    this.store.audit.append({ actor: `ekyc:${this.provider.name}`, action: 'kyc.completed', entity: 'kyc_session', entityId: session.id, details: { status: result.status, reasons: result.reasons, requestedBy: actor } });
    this.smes.setKycStatus(session.smeId, result.status, `ekyc:${this.provider.name}`);
    // The verified name goes on the agreements; the selfie fingerprint backs sign-in with a live selfie.
    const user = session.userId ? this.store.users.get(session.userId) : undefined;
    if (user && result.status === 'verified') {
      user.fullName = result.extracted.fullName ?? user.fullName;
      user.identityPhotoSha256 = session.documents.find((d) => d.side === 'selfie')?.sha256;
      this.store.users.put(user);
    }
    return session;
  }

  /** For the self-service password reset: last 4 of the national ID and the date of birth, once verified. */
  identityOf(smeId: string | undefined) {
    if (!smeId) return undefined;
    const s = this.store.kycSessions.bySme(smeId).filter((x) => x.status === 'verified').at(-1);
    return s && { nidLast4: s.nationalIdNo.slice(-4), dob: s.result?.extracted.dateOfBirth ?? '' };
  }

  latest(smeId: string): KycSession | undefined {
    return this.store.kycSessions.bySme(smeId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  get(sessionId: string): KycSession {
    const s = this.store.kycSessions.get(sessionId);
    if (!s) throw notFound('KYC session');
    return s;
  }

  static view(s: KycSession) {
    return { ...s, nationalIdNo: maskNationalId(s.nationalIdNo), documents: s.documents.map(({ side, bytes, at }) => ({ side, bytes, at })) };
  }
}
