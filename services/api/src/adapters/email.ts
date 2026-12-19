// Email boundary for notices and account messages. Production: an email
// service hosted in Egypt (or Tadfuq's own mail server); no provider that stores
// customer data abroad (FRA Decree 139). Until chosen, the mock below.

export interface EmailMessage { to: string; subject: string; text: string; purpose: 'notice' | 'account' }

export interface EmailSender {
  send(msg: EmailMessage): Promise<{ accepted: boolean; messageId: string }>;
}

export class MockEmail implements EmailSender {
  readonly sent: EmailMessage[] = [];
  async send(msg: EmailMessage) { this.sent.push(msg); return { accepted: true, messageId: `mock-mail-${this.sent.length}` }; }
}
