import { recordSimulated } from '../lib/simulation.js';
// SMS boundary. Primary: Cequens (Egypt). A second provider (e.g. Victory
// Link) can be chained as a fallback with FallbackSms. One-time codes are
// passed through and never logged or stored by Tadfuq in clear text.

export interface SmsMessage { to: string; text: string; purpose: 'otp' | 'notice' }
export interface SmsResult { provider: string; messageId: string; accepted: boolean; reason?: string }

export interface SmsSender {
  readonly name: string;
  send(msg: SmsMessage): Promise<SmsResult>;
}

/**
 * Cequens SMS API (POST {base}/sms/v1/messages, bearer token). Base URL, token
 * and sender name come from configuration. Confirm the payload against the
 * API version in the signed Cequens contract before going live.
 */
export class CequensSms implements SmsSender {
  readonly name = 'cequens';
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly senderName: string) {}
  async send(msg: SmsMessage): Promise<SmsResult> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/sms/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ senderName: this.senderName, messageType: 'text', recipients: msg.to, messageText: msg.text }),
    });
    if (!res.ok) return { provider: this.name, messageId: '', accepted: false, reason: `HTTP ${res.status}` };
    const body = (await res.json().catch(() => ({}))) as { data?: { SentSMSIDs?: { SMSId?: string }[] } };
    return { provider: this.name, messageId: body.data?.SentSMSIDs?.[0]?.SMSId ?? '', accepted: true };
  }
}

/** Tries each provider in order until one accepts. */
export class FallbackSms implements SmsSender {
  readonly name: string;
  constructor(private readonly providers: SmsSender[]) { this.name = providers.map((p) => p.name).join('>'); }
  async send(msg: SmsMessage): Promise<SmsResult> {
    let last: SmsResult = { provider: 'none', messageId: '', accepted: false, reason: 'no providers' };
    for (const p of this.providers) {
      try { last = await p.send(msg); } catch (e) { last = { provider: p.name, messageId: '', accepted: false, reason: (e as Error).message }; }
      if (last.accepted) return last;
    }
    return last;
  }
}

/** Development and tests: keeps messages in memory so tests can read the code. */
export class MockSms implements SmsSender {
  readonly name = 'mock';
  readonly sent: SmsMessage[] = [];
  async send(msg: SmsMessage) { this.sent.push(msg); recordSimulated({ kind: 'sms', to: msg.to, text: msg.text }); return { provider: this.name, messageId: `mock-${this.sent.length}`, accepted: true }; }
  lastCodeFor(to: string) { return [...this.sent].reverse().find((m) => m.to === to)?.text.match(/\b(\d{6})\b/)?.[1]; }
}
