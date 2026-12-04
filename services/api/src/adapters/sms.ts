// SMS gateway (CEQUENS first, Victory Link as fallback, both Egyptian, NTRA-licensed)
// and email delivery. Sign-in and signing codes are never stored in logs.

export interface SmsProvider {
  send(mobile: string, text: string, kind?: 'code' | 'notice'): Promise<{ providerRef: string }>;
}
export interface EmailProvider {
  send(to: string, subject: string, text: string): Promise<void>;
}

export interface SentMessage { at: string; to: string; text: string; kind: 'code' | 'notice'; channel: 'sms' | 'email'; provider: string }

/** Records messages instead of sending them; the demo shows them in an on-screen inbox. */
export class MockSmsProvider implements SmsProvider {
  readonly sent: SentMessage[] = [];
  async send(mobile: string, text: string, kind: 'code' | 'notice' = 'notice') {
    this.sent.push({ at: new Date().toISOString(), to: mobile, text, kind, channel: 'sms', provider: 'mock-cequens' });
    return { providerRef: `MOCK-SMS-${this.sent.length}` };
  }
}

export class MockEmailProvider implements EmailProvider {
  constructor(private readonly log: SentMessage[]) {}
  async send(to: string, subject: string, text: string) {
    this.log.push({ at: new Date().toISOString(), to, text: `${subject}: ${text}`, kind: 'code', channel: 'email', provider: 'mock-email' });
  }
}
