// eKYC provider boundary (Valify or Digified, both FRA-approved). Used here for
// the "SMS code and a live selfie" sign-in step: the provider compares a fresh
// selfie with the photo from the customer's verified national ID.

export interface FaceMatchResult { match: boolean; score: number; liveness: boolean; providerRef: string }

export interface IdentityProvider {
  faceMatch(subject: string, selfieJpegBase64: string): Promise<FaceMatchResult>;
}

/** Tests and demos: any image matches, unless its data contains "mismatch" or "spoof". */
export class MockIdentityProvider implements IdentityProvider {
  async faceMatch(subject: string, selfie: string): Promise<FaceMatchResult> {
    const spoof = selfie.includes('spoof');
    const match = !selfie.includes('mismatch') && !spoof;
    return { match, score: match ? 0.97 : 0.21, liveness: !spoof, providerRef: `mock-fm-${subject.slice(0, 8)}` };
  }
}
