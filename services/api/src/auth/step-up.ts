import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { IdentityProvider } from '../adapters/identity.js';
import type { SmsSender } from '../adapters/sms.js';
import { rateLimit, type KeyValue } from '../infra/kv.js';
import { AppError } from '../lib/errors.js';
import type { Store } from '../repositories/store.js';
import { stepUpKey, type Principal } from './authenticate.js';

/**
 * The FRA Decision 140 second step for customers who don't use a passkey or
 * "this phone": after the Keycloak password sign-in, an SMS code plus either
 * the approximate location or a live selfie. Passkeys are handled by Keycloak
 * itself (WebAuthn) and arrive as amr=webauthn in the token.
 */
export type StepUpMethod = 'sms_location' | 'sms_selfie';

export interface StepUpContext { ip?: string; userAgent?: string }
export interface Location { lat: number; lon: number; accuracyM?: number }

const CODE_TTL_SEC = 5 * 60;
const MAX_ATTEMPTS = 5;
const SENDS_PER_WINDOW = 3;
const SEND_WINDOW_SEC = 15 * 60;
const STEP_UP_TTL_SEC = 30 * 24 * 3600;   // never longer than the Keycloak session it is tied to

interface Pending { hash: string; method: StepUpMethod; attempts: number; subject: string }

export class StepUpService {
  constructor(
    private readonly kv: KeyValue,
    private readonly store: Store,
    private readonly sms: SmsSender,
    private readonly identity: IdentityProvider,
  ) {}

  async start(p: Principal, method: StepUpMethod, phone: string | undefined, lang: 'en' | 'ar', ctx: StepUpContext) {
    const sid = requireSession(p);
    if (!phone) throw new AppError(422, 'no_verified_mobile', 'No verified mobile number on this account');
    const rl = await rateLimit(this.kv, `stepup-send:${p.subject}`, SENDS_PER_WINDOW, SEND_WINDOW_SEC);
    if (!rl.allowed) throw new AppError(429, 'too_many_codes', 'Too many codes requested. Try again in 15 minutes');

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const pending: Pending = { hash: hashCode(sid, code), method, attempts: 0, subject: p.subject };
    await this.kv.set(otpKey(sid), JSON.stringify(pending), CODE_TTL_SEC);
    const text = lang === 'ar'
      ? `رمز الدخول إلى تدفق: ${code}. صالح 5 دقائق. لا تشاركه مع أحد، فتدفق لا تطلبه أبدًا.`
      : `Your Tadfuq sign-in code is ${code}. Valid for 5 minutes. Never share it: Tadfuq will never ask for it.`;
    const sent = await this.sms.send({ to: phone, text, purpose: 'otp' });
    if (!sent.accepted) throw new AppError(502, 'sms_failed', 'We could not send the code. Try again or choose another way');
    await this.store.signIns.append({ subject: p.subject, realm: p.realm, method, factors: ['password'], outcome: 'success', ip: ctx.ip, userAgent: ctx.userAgent });
    return { expiresInSec: CODE_TTL_SEC, sendsLeft: rl.remaining, maskedPhone: mask(phone) };
  }

  async verify(p: Principal, input: { code: string; location?: Location; selfieJpegBase64?: string }, ctx: StepUpContext) {
    const sid = requireSession(p);
    const raw = await this.kv.get(otpKey(sid));
    if (!raw) throw new AppError(410, 'code_expired', 'The code has expired. Ask for a new one');
    const pending = JSON.parse(raw) as Pending;
    if (pending.subject !== p.subject) throw new AppError(403, 'forbidden', 'This code belongs to another session');

    const fail = async (reason: string) => {
      pending.attempts++;
      const locked = pending.attempts >= MAX_ATTEMPTS;
      if (locked) await this.kv.del(otpKey(sid)); else await this.kv.set(otpKey(sid), JSON.stringify(pending), CODE_TTL_SEC);
      await this.store.signIns.append({ subject: p.subject, realm: p.realm, method: pending.method, factors: ['password'],
        outcome: locked ? 'locked' : 'failure', ip: ctx.ip, userAgent: ctx.userAgent, location: input.location });
      throw new AppError(401, locked ? 'too_many_attempts' : 'second_step_failed',
        locked ? 'Too many wrong attempts. Ask for a new code' : `${reason}. ${MAX_ATTEMPTS - pending.attempts} attempt(s) left`);
    };

    if (!safeEqual(pending.hash, hashCode(sid, input.code))) return fail('Wrong code');
    const factors = ['password', 'sms_otp'];
    if (pending.method === 'sms_location') {
      if (!input.location || !validLocation(input.location)) return fail('Share your location to finish signing in');
      factors.push('location');
    } else {
      if (!input.selfieJpegBase64) return fail('Take a selfie to finish signing in');
      const fm = await this.identity.faceMatch(p.subject, input.selfieJpegBase64);
      if (!fm.liveness || !fm.match) return fail('The selfie did not match your identity photo');
      factors.push('selfie');
    }

    await this.kv.del(otpKey(sid));
    await this.kv.set(stepUpKey(sid), p.subject, STEP_UP_TTL_SEC);
    await this.store.signIns.append({ subject: p.subject, realm: p.realm, method: pending.method, factors, outcome: 'success',
      ip: ctx.ip, userAgent: ctx.userAgent, location: input.location });
    return { secondFactor: true, factors };
  }
}

const otpKey = (sid: string) => `otp:${sid}`;
const hashCode = (sid: string, code: string) => createHash('sha256').update(`${sid}:${code}`).digest('hex');
const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const mask = (phone: string) => phone.replace(/\d(?=\d{3})/g, '•');
const validLocation = (l: Location) =>
  Number.isFinite(l.lat) && Number.isFinite(l.lon) && Math.abs(l.lat) <= 90 && Math.abs(l.lon) <= 180;
function requireSession(p: Principal): string {
  if (!p.sessionId) throw new AppError(400, 'no_session', 'This token has no session id');
  return p.sessionId;
}
