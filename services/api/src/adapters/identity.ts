// eKYC provider boundary (Valify or Digified, both FRA-approved). Two uses:
//  - onboarding: the signatory's national ID (front and back) and a live selfie
//    are checked against the Civil Status records and each other;
//  - sign-in: "SMS code and a live selfie" compares a fresh selfie with the
//    photo from the verified national ID.

export interface FaceMatchResult { match: boolean; score: number; liveness: boolean; providerRef: string }

export interface NationalIdCheckInput {
  nationalId: string;               // 14 digits
  fullName: string;                 // as printed on the ID (Arabic)
  frontJpegBase64: string;
  backJpegBase64: string;
  selfieJpegBase64: string;
}
export interface NationalIdCheckResult {
  status: 'verified' | 'checking' | 'not_verified';
  reason?: string;
  providerRef: string;
}

export interface IdentityProvider {
  verifyNationalId(subject: string, input: NationalIdCheckInput): Promise<NationalIdCheckResult>;
  faceMatch(subject: string, selfieJpegBase64: string): Promise<FaceMatchResult>;
}

/**
 * Tests and demos. National ID 29001011234567 passes; 29001011200007 fails
 * (as in the demo guide); any other valid ID passes unless an image contains
 * "mismatch" or "spoof"; a selfie containing "slow" returns "checking".
 */
export class MockIdentityProvider implements IdentityProvider {
  async verifyNationalId(subject: string, i: NationalIdCheckInput): Promise<NationalIdCheckResult> {
    const providerRef = `mock-kyc-${subject.slice(0, 8)}-${i.nationalId.slice(-4)}`;
    if (i.nationalId === '29001011200007') return { status: 'not_verified', reason: 'The ID number does not match the Civil Status records', providerRef };
    if ([i.frontJpegBase64, i.backJpegBase64, i.selfieJpegBase64].some((x) => x.includes('spoof'))) {
      return { status: 'not_verified', reason: 'Liveness check failed: take the selfie again in good light', providerRef };
    }
    if (i.selfieJpegBase64.includes('mismatch')) return { status: 'not_verified', reason: 'The selfie does not match the ID photo', providerRef };
    if (i.selfieJpegBase64.includes('slow')) return { status: 'checking', providerRef };
    return { status: 'verified', providerRef };
  }

  async faceMatch(subject: string, selfie: string): Promise<FaceMatchResult> {
    const spoof = selfie.includes('spoof');
    const match = !selfie.includes('mismatch') && !spoof;
    return { match, score: match ? 0.97 : 0.21, liveness: !spoof, providerRef: `mock-fm-${subject.slice(0, 8)}` };
  }
}
