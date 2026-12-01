import { randomBytes, randomInt, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import type { SmsProvider } from '../../adapters/sms.js';
import type { User } from '../../domain/types.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import type { Store } from '../../repositories/store.js';

/**
 * Sign-up and sign-in for the SME Portal until Keycloak (OIDC) is in place.
 * Registration: details → SMS one-time password → verified user + session token.
 * Sessions and OTPs live in memory, so a restart signs everyone out.
 */
export interface RegisterInput { fullName: string; mobile: string; email: string; password: string }

const OTP_TTL_MS = 5 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 12 * 3_600_000;

export const normalizeMobile = (raw: string): string | undefined => {
  const digits = raw.replace(/[\s\-()]/g, '');
  const m = digits.match(/^(?:\+?20|0020|0)?(1[0125]\d{8})$/);   // Egyptian mobiles: 010, 011, 012, 015
  return m ? `+20${m[1]}` : undefined;
};

const hashPassword = (password: string) => {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 32).toString('hex')}`;
};
const checkPassword = (password: string, stored: string) => {
  const [salt, hash] = stored.split(':');
  const a = scryptSync(password, salt, 32);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export class AuthService {
  private otps = new Map<string, { codeHash: string; expiresAt: number; attempts: number }>();
  private sessions = new Map<string, { userId: string; expiresAt: number }>();

  constructor(
    private readonly store: Store,
    private readonly sms: SmsProvider,
    /** Demo mode: a fixed code that is also returned to the client. Never set in production. */
    private readonly fixedOtp?: string,
  ) {}

  async register(input: RegisterInput, actor: string): Promise<{ user: User; devCode?: string }> {
    const mobile = normalizeMobile(input.mobile);
    if (!mobile) throw unprocessable('Enter an Egyptian mobile number, e.g. 010 1234 5678');
    if (input.password.length < 8) throw unprocessable('Password must be at least 8 characters');
    const email = input.email.trim().toLowerCase();
    const existing = this.store.users.byMobile(mobile) ?? this.store.users.byEmail(email);
    if (existing?.mobileVerified) throw conflict('An account with this mobile or email already exists: sign in instead');

    const user: User = {
      id: existing?.id ?? this.store.newId(), fullName: input.fullName.trim(), mobile, email,
      passwordHash: hashPassword(input.password), mobileVerified: false, role: 'owner',
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.store.users.put(user);
    this.store.audit.append({ actor, action: 'user.registered', entity: 'user', entityId: user.id, details: { mobile: maskMobile(mobile) } });
    const devCode = await this.sendOtp(user);
    return { user, devCode };
  }

  async resendOtp(userId: string): Promise<{ devCode?: string }> {
    const user = this.get(userId);
    if (user.mobileVerified) throw conflict('Mobile number is already verified');
    return { devCode: await this.sendOtp(user) };
  }

  verifyOtp(userId: string, code: string, actor: string): { user: User; token: string } {
    const user = this.get(userId);
    const otp = this.otps.get(userId);
    if (!otp || otp.expiresAt < Date.now()) throw new AppError(410, 'otp_expired', 'The code has expired: ask for a new one');
    if (otp.attempts >= OTP_MAX_ATTEMPTS) throw new AppError(429, 'otp_locked', 'Too many wrong codes: ask for a new one');
    if (sha(code.trim()) !== otp.codeHash) {
      otp.attempts++;
      throw unprocessable(`Wrong code: ${OTP_MAX_ATTEMPTS - otp.attempts} tries left`);
    }
    this.otps.delete(userId);
    user.mobileVerified = true;
    this.store.users.put(user);
    this.store.audit.append({ actor, action: 'user.mobile_verified', entity: 'user', entityId: user.id, details: {} });
    return { user, token: this.newSession(user.id) };
  }

  login(identifier: string, password: string, actor: string): { user: User; token: string } {
    const mobile = normalizeMobile(identifier);
    const user = (mobile && this.store.users.byMobile(mobile)) || this.store.users.byEmail(identifier.trim());
    if (!user || !checkPassword(password, user.passwordHash)) throw new AppError(401, 'invalid_login', 'Mobile/email or password is wrong');
    if (!user.mobileVerified) throw new AppError(403, 'unverified', 'Verify your mobile number first');
    this.store.audit.append({ actor, action: 'user.signed_in', entity: 'user', entityId: user.id, details: {} });
    return { user, token: this.newSession(user.id) };
  }

  userForToken(token: string | undefined): User | undefined {
    if (!token) return undefined;
    const s = this.sessions.get(token);
    if (!s || s.expiresAt < Date.now()) return undefined;
    return this.store.users.get(s.userId);
  }

  linkSme(userId: string, smeId: string) {
    const user = this.get(userId);
    user.smeId = smeId;
    this.store.users.put(user);
  }

  get(userId: string): User {
    const u = this.store.users.get(userId);
    if (!u) throw notFound('User');
    return u;
  }

  static view(u: User) {
    const { passwordHash, ...rest } = u;
    return rest;
  }

  private async sendOtp(user: User): Promise<string | undefined> {
    const code = this.fixedOtp ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
    this.otps.set(user.id, { codeHash: sha(code), expiresAt: Date.now() + OTP_TTL_MS, attempts: 0 });
    await this.sms.send(user.mobile, `Tadfuq code: ${code}. Valid for 5 minutes. Do not share it.`);
    return this.fixedOtp ? code : undefined;
  }

  private newSession(userId: string) {
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(token, { userId, expiresAt: Date.now() + SESSION_TTL_MS });
    return token;
  }
}

export const maskMobile = (m: string) => `${m.slice(0, 5)}*****${m.slice(-3)}`;
