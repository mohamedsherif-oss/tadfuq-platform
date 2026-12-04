// e-KYC provider for the SME's legal representative (FRA Decree 140 of 2023:
// digital identity verification). Candidates are FRA-approved Egyptian providers
// that check the national ID against the Civil Status Organization and run a
// liveness + face-match test. Images go to the provider; Tadfuq keeps only hashes
// and the result.

import type { KycResult } from '../domain/types.js';

export interface EkycSubject { fullName: string; nationalIdNo: string; mobile?: string }
export interface EkycImage { side: 'front' | 'back' | 'selfie'; mime: string; data: Buffer }

export interface EkycProvider {
  readonly name: string;
  startSession(subject: EkycSubject): Promise<{ providerRef: string }>;
  submitImage(providerRef: string, image: EkycImage): Promise<{ accepted: boolean; reason?: string }>;
  /** Runs document, data, face-match, liveness and sanctions checks. */
  verify(providerRef: string): Promise<KycResult>;
}

/**
 * Deterministic fake for development and demos. It accepts any reasonably sized
 * image and approves the subject, except national IDs on the `rejectIds` list.
 */
export class MockEkycProvider implements EkycProvider {
  readonly name = 'mock-ekyc';
  private sessions = new Map<string, { subject: EkycSubject; sides: Set<EkycImage['side']> }>();
  constructor(private readonly rejectIds: string[] = [], private readonly watchlist: string[] = []) {}

  async startSession(subject: EkycSubject) {
    const providerRef = `MOCK-KYC-${this.sessions.size + 1}-${Date.now().toString(36)}`;
    this.sessions.set(providerRef, { subject, sides: new Set() });
    return { providerRef };
  }

  async submitImage(providerRef: string, image: EkycImage) {
    const s = this.sessions.get(providerRef);
    if (!s) return { accepted: false, reason: 'Unknown session' };
    if (!/^image\/(jpeg|png|webp)$/.test(image.mime)) return { accepted: false, reason: 'Use a JPEG, PNG or WebP photo' };
    if (image.data.length < 2_000) return { accepted: false, reason: 'Photo is too small or blurry; take it again' };
    s.sides.add(image.side);
    return { accepted: true };
  }

  async verify(providerRef: string): Promise<KycResult> {
    const s = this.sessions.get(providerRef);
    if (!s) throw new Error('Unknown session');
    const has = (side: EkycImage['side']) => s.sides.has(side);
    const rejectedId = this.rejectIds.includes(s.subject.nationalIdNo);
    const sanctioned = this.watchlist.some((w) => s.subject.fullName.toLowerCase().includes(w.toLowerCase()));
    // Stable pseudo-scores so the same person always gets the same numbers.
    const seed = [...s.subject.nationalIdNo].reduce((a, c) => a + Number(c), 0);
    const checks: KycResult['checks'] = [
      { name: 'document_authentic', passed: has('front') && has('back') && !rejectedId, score: has('front') && has('back') ? 0.97 : 0 },
      { name: 'data_match', passed: !rejectedId, score: rejectedId ? 0.41 : 0.99 },
      { name: 'face_match', passed: has('selfie') && !rejectedId, score: has('selfie') ? 0.9 + (seed % 9) / 100 : 0 },
      { name: 'liveness', passed: has('selfie'), score: has('selfie') ? 0.95 : 0 },
      { name: 'sanctions', passed: !sanctioned },
    ];
    const reasons: string[] = [];
    if (!has('front') || !has('back')) reasons.push('Both sides of the national ID are needed');
    if (!has('selfie')) reasons.push('A live selfie is needed');
    if (rejectedId) reasons.push('National ID data did not match the Civil Status record');
    if (sanctioned) reasons.push('Name matched a sanctions list: referred to compliance');
    return {
      status: checks.every((c) => c.passed) ? 'verified' : 'rejected',
      checks,
      extracted: { fullName: s.subject.fullName },
      reasons,
    };
  }
}
