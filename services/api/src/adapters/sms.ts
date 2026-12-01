// SMS gateway for one-time passwords. In production this is a CBE/NTRA-compliant
// Egyptian SMS aggregator (e.g. Vodafone or Cequens) reached through its API.

export interface SmsProvider {
  send(mobile: string, text: string): Promise<{ providerRef: string }>;
}

/** Records messages instead of sending them. */
export class MockSmsProvider implements SmsProvider {
  readonly sent: { mobile: string; text: string }[] = [];
  async send(mobile: string, text: string) {
    this.sent.push({ mobile, text });
    return { providerRef: `MOCK-SMS-${this.sent.length}` };
  }
}
