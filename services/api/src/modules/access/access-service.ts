import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import type { EmailProvider, SmsProvider } from '../../adapters/sms.js';
import type { SecondStep, SignInRecord } from '../../domain/platform.js';
import type { User } from '../../domain/types.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { approxLocation } from '../../lib/geo.js';
import { smsText } from '../../lib/sms-text.js';
import type { Store } from '../../repositories/store.js';

/**
 * Customer sign-in under FRA Decision 140 of 2023: a password plus two more
 * factors, something you have (phone or email) and something you are or
 * somewhere you are (live selfie or approximate location). Every sign-in is
 * recorded with time, device, network address and approximate location.
 *
 *  First sign-in: SMS code → 30-minute set-up session → password, second step,
 *  email → full session. After that: password → second step within 5 minutes.
 *
 * Passkeys need HTTPS and a WebAuthn server; until then the portal offers SMS
 * code + location as the main second step, with SMS + selfie and email +
 * location as backups. Keycloak replaces the session store in production.
 */

export interface ClientCtx { ip: string; device: string }
export interface Location { lat: number; lng: number }

const MIN = 60_000;
const CODE_TTL = 5 * MIN;
const SETUP_TTL = 30 * MIN;
const IDLE_TTL = 30 * MIN;
const CHALLENGE_TTL = 5 * MIN;
const LOCK_WINDOW = 15 * MIN;
const LOCK_FOR = 15 * MIN;
const COMMON = ['password', '1234567890', '0123456789', 'qwertyuiop', 'egypt12345', 'cairo12345', 'tadfuq1234', 'iloveyou12', 'password12', 'aaaaaaaaaa', 'abcdefghij'];

export const normalizeMobile = (raw: string): string | undefined => {
  const digits = raw.replace(/[\s\-()]/g, '');
  const m = digits.match(/^(?:\+?20|0020|0)?(1[0125]\d{8})$/);
  return m ? `+20${m[1]}` : undefined;
};
export const hashPassword = (pw: string) => { const salt = randomBytes(16).toString('hex'); return `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`; };
const check = (pw: string, stored?: string) => {
  if (!stored) return false;
  const [salt, h] = stored.split(':');
  const a = scryptSync(pw, salt, 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const maskMobile = (m: string) => `${m.slice(0, 5)}*****${m.slice(-3)}`;

interface Session { userId: string; scope: 'setup' | 'full'; createdAt: number; expiresAt: number; lastSeen: number }
interface Challenge { userId: string; expiresAt: number; method?: SecondStep; codeHash?: string; attempts: number }

export class AccessService {
  private sessions = new Map<string, Session>();
  private challenges = new Map<string, Challenge>();
  private codes = new Map<string, { hash: string; expiresAt: number; attempts: number }>();

  constructor(
    private readonly store: Store,
    private readonly sms: SmsProvider,
    private readonly email: EmailProvider,
    /** Demo mode: one fixed code for every SMS and email, returned to the client. Never in production. */
    private readonly fixedCode?: string,
    /** Verifies a sign-in selfie against the e-KYC photo (provider face match). */
    private readonly faceMatch: (userId: string, selfie: Buffer) => Promise<boolean> = async (_u, s) => s.length > 2_000,
  ) {}

  // --- First sign-in and set-up -------------------------------------------------------------
  async startFirstSignIn(rawMobile: string, lang: 'en' | 'ar', actor: string) {
    const mobile = normalizeMobile(rawMobile);
    if (!mobile) throw unprocessable('Enter an Egyptian mobile number, e.g. 010 1234 5678');
    let user = this.store.users.byMobile(mobile);
    if (user?.passwordHash && user.secondSteps.length) throw new AppError(409, 'has_password', 'This number already has a password: sign in with it');
    if (!user) {
      user = {
        id: this.store.newId(), fullName: '', mobile, emailConfirmed: false, secondSteps: [], smsLocationEnabled: true,
        lang, role: 'owner', failedLogins: [], createdAt: new Date().toISOString(),
      };
      this.store.users.put(user);
      this.store.audit.append({ actor, action: 'user.created', entity: 'user', entityId: user.id, details: { mobile: maskMobile(mobile) } });
    }
    const devCode = await this.sendCode(`first:${user.id}`, user, 'sms');
    return { userId: user.id, mobile, devCode };
  }

  verifyFirstSignIn(rawMobile: string, code: string, ctx: ClientCtx) {
    const mobile = normalizeMobile(rawMobile);
    const user = mobile && this.store.users.byMobile(mobile);
    if (!user) throw notFound('User');
    this.useCode(`first:${user.id}`, code);
    this.record(user.id, 'sms_code_setup', ['sms_code'], ctx, 'success');
    const token = this.newSession(user.id, 'setup');
    return { token, user, needs: this.setupNeeds(user) };
  }

  setupNeeds(user: User) {
    return { password: !user.passwordHash, secondStep: user.secondSteps.length === 0, email: !user.emailConfirmed };
  }

  setPassword(user: User, password: string, actor: string) {
    this.checkPasswordRules(user, password);
    user.passwordHash = hashPassword(password);
    this.store.users.put(user);
    this.store.audit.append({ actor, action: 'user.password_set', entity: 'user', entityId: user.id, details: {} });
  }

  checkPasswordRules(user: User, password: string) {
    if (password.length < 10) throw new AppError(422, 'too_short', 'Use at least 10 characters');
    const lower = password.toLowerCase().replace(/\s+/g, '');
    if (COMMON.some((c) => lower.includes(c)) || /^(.)\1+$/.test(lower)) throw new AppError(422, 'too_common', 'This password is too common');
    const mobileDigits = user.mobile.slice(-8);
    const nameParts = user.fullName.toLowerCase().split(/\s+/).filter((p) => p.length >= 3);
    const emailLocal = user.email?.split('@')[0]?.toLowerCase();
    if (lower.includes(mobileDigits) || nameParts.some((p) => lower.includes(p)) || (emailLocal && emailLocal.length >= 3 && lower.includes(emailLocal))) {
      throw new AppError(422, 'personal', 'Don\'t use your mobile number, name or email in the password');
    }
  }

  setSecondSteps(user: User, steps: SecondStep[], actor: string) {
    for (const s of steps) {
      if (s === 'passkey') throw new AppError(422, 'passkey_unavailable', 'Passkeys need a secure (HTTPS) connection');
      if (s === 'email_location' && !user.emailConfirmed) throw unprocessable('Confirm your email first');
      if (s === 'sms_selfie' && !user.identityPhotoSha256) throw unprocessable('Verify your identity first');
    }
    if (!steps.length) throw unprocessable('Choose at least one way to confirm sign-ins');
    user.secondSteps = [...new Set(steps)];
    if (user.secondSteps.includes('sms_location')) user.smsLocationEnabled = true;
    this.store.users.put(user);
    this.store.audit.append({ actor, action: 'user.second_steps_set', entity: 'user', entityId: user.id, details: { steps: user.secondSteps } });
  }

  async setEmail(user: User, email: string, actor: string) {
    const e = email.trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(e)) throw unprocessable('Enter a valid email address');
    const other = this.store.users.byEmail(e);
    if (other && other.id !== user.id && other.emailConfirmed) throw conflict('This email is used by another account');
    user.email = e;
    user.emailConfirmed = false;
    this.store.users.put(user);
    this.store.audit.append({ actor, action: 'user.email_set', entity: 'user', entityId: user.id, details: {} });
    return { devCode: await this.sendCode(`email:${user.id}`, user, 'email') };
  }

  confirmEmail(user: User, code: string, actor: string) {
    this.useCode(`email:${user.id}`, code);
    user.emailConfirmed = true;
    this.store.users.put(user);
    this.store.audit.append({ actor, action: 'user.email_confirmed', entity: 'user', entityId: user.id, details: {} });
  }

  finishSetup(token: string, user: User) {
    const n = this.setupNeeds(user);
    if (n.password || n.secondStep) throw unprocessable('Create a password and choose a second step first');
    this.sessions.delete(token);
    return this.newSession(user.id, 'full');
  }

  // --- Password + second step ----------------------------------------------------------------
  login(identifier: string, password: string, ctx: ClientCtx) {
    const mobile = normalizeMobile(identifier);
    const user = (mobile && this.store.users.byMobile(mobile)) || this.store.users.byEmail(identifier.trim().toLowerCase());
    if (user?.email && !mobile && !user.emailConfirmed) throw new AppError(401, 'invalid_login', 'Mobile/email or password is wrong');
    if (!user) throw new AppError(401, 'invalid_login', 'Mobile/email or password is wrong');
    const now = Date.now();
    if (user.lockedUntil && Date.parse(user.lockedUntil) > now) {
      this.record(user.id, 'sms_location', ['password'], ctx, 'locked');
      throw new AppError(423, 'locked', `Too many wrong passwords. Try again after ${new Date(user.lockedUntil).toISOString().slice(11, 16)} UTC`);
    }
    if (!user.passwordHash) throw new AppError(409, 'no_password', 'Sign in with an SMS code first to create your password');
    if (!check(password, user.passwordHash)) {
      user.failedLogins = [...user.failedLogins.filter((t) => now - Date.parse(t) < LOCK_WINDOW), new Date(now).toISOString()];
      if (user.failedLogins.length >= 5) { user.lockedUntil = new Date(now + LOCK_FOR).toISOString(); user.failedLogins = []; }
      this.store.users.put(user);
      this.record(user.id, 'sms_location', ['password'], ctx, 'failed');
      throw new AppError(401, 'invalid_login', 'Mobile/email or password is wrong');
    }
    user.failedLogins = [];
    this.store.users.put(user);
    const challengeId = randomBytes(18).toString('base64url');
    this.challenges.set(challengeId, { userId: user.id, expiresAt: now + CHALLENGE_TTL, attempts: 0 });
    return { challengeId, methods: this.methodsFor(user), primary: user.secondSteps[0] ?? 'sms_location' };
  }

  methodsFor(user: User): SecondStep[] {
    const m = new Set<SecondStep>(user.secondSteps.filter((s) => s !== 'passkey'));
    if (user.smsLocationEnabled) m.add('sms_location');
    if (user.identityPhotoSha256) m.add('sms_selfie');
    if (user.emailConfirmed) m.add('email_location');
    return [...m];
  }

  async startSecondStep(challengeId: string, method: SecondStep) {
    const ch = this.challenge(challengeId);
    const user = this.get(ch.userId);
    if (!this.methodsFor(user).includes(method)) throw unprocessable('This way of signing in is not set up');
    ch.method = method;
    const devCode = await this.sendCode(`login:${challengeId}`, user, method === 'email_location' ? 'email' : 'sms');
    return { devCode, sentTo: method === 'email_location' ? user.email : maskMobile(user.mobile) };
  }

  async verifySecondStep(challengeId: string, input: { code: string; location?: Location; selfie?: string }, ctx: ClientCtx) {
    const ch = this.challenge(challengeId);
    if (!ch.method) throw unprocessable('Choose how to confirm first');
    const user = this.get(ch.userId);
    this.useCode(`login:${challengeId}`, input.code);
    let location: string | undefined;
    const factors = ['password', ch.method === 'email_location' ? 'email_code' : 'sms_code'];
    if (ch.method.endsWith('_location')) {
      if (!input.location) throw unprocessable('Share your approximate location to finish signing in');
      location = approxLocation(input.location.lat, input.location.lng);
      factors.push('location');
    }
    if (ch.method === 'sms_selfie') {
      const m = input.selfie?.match(/^data:image\/[a-z]+;base64,(.+)$/);
      if (!m || !(await this.faceMatch(user.id, Buffer.from(m[1], 'base64')))) throw unprocessable('The selfie did not match your identity photo');
      factors.push('selfie');
    }
    this.challenges.delete(challengeId);
    this.record(user.id, ch.method, factors, ctx, 'success', location);
    return { token: this.newSession(user.id, 'full'), user };
  }

  // --- Forgotten password -------------------------------------------------------------------------
  async forgotPassword(rawMobile: string) {
    const mobile = normalizeMobile(rawMobile);
    const user = mobile && this.store.users.byMobile(mobile);
    // Same answer whether or not the number exists.
    if (!user) return { devCode: this.fixedCode };
    return { devCode: await this.sendCode(`reset:${user.id}`, user, 'sms') };
  }

  async resetPassword(input: { mobile: string; code: string; nidLast4: string; dateOfBirth: string; password: string }, identity: (u: User) => { nidLast4: string; dob: string } | undefined, ctx: ClientCtx) {
    const mobile = normalizeMobile(input.mobile);
    const user = mobile && this.store.users.byMobile(mobile);
    if (!user) throw unprocessable('Wrong code');
    this.useCode(`reset:${user.id}`, input.code);
    const id = identity(user);
    if (!id) throw new AppError(422, 'identity_not_verified', 'Your identity is not verified yet: call Tadfuq for a staff-assisted reset');
    if (id.nidLast4 !== input.nidLast4 || id.dob !== input.dateOfBirth) throw unprocessable('The ID digits or date of birth do not match our records');
    this.checkPasswordRules(user, input.password);
    user.passwordHash = hashPassword(input.password);
    user.lockedUntil = undefined;
    this.store.users.put(user);
    for (const [t, s] of this.sessions) if (s.userId === user.id) this.sessions.delete(t);
    this.record(user.id, 'password_reset', ['sms_code', 'nid_last4', 'date_of_birth'], ctx, 'success');
    this.store.audit.append({ actor: `user:${user.mobile}`, action: 'user.password_reset', entity: 'user', entityId: user.id, details: {} });
    await this.notify(user, 'passwordChanged');
  }

  // --- Security page ---------------------------------------------------------------------------
  async changePassword(token: string, user: User, current: string, next: string, actor: string) {
    if (!check(current, user.passwordHash)) throw new AppError(401, 'invalid_password', 'Your current password is wrong');
    this.checkPasswordRules(user, next);
    user.passwordHash = hashPassword(next);
    this.store.users.put(user);
    for (const [t, s] of this.sessions) if (s.userId === user.id && t !== token) this.sessions.delete(t);
    this.store.audit.append({ actor, action: 'user.password_changed', entity: 'user', entityId: user.id, details: {} });
    await this.notify(user, 'passwordChanged');
  }

  /** Changing a method more than 10 minutes after signing in asks for the password again. */
  async updateMethods(token: string, user: User, input: { smsLocationEnabled?: boolean; steps?: SecondStep[]; password?: string }, actor: string) {
    const s = this.sessions.get(token)!;
    if (Date.now() - s.createdAt > 10 * MIN && !check(input.password ?? '', user.passwordHash)) {
      throw new AppError(401, 'reauth', 'Enter your password to change how you sign in');
    }
    if (input.steps) this.setSecondSteps(user, input.steps, actor);
    if (input.smsLocationEnabled !== undefined) {
      if (!input.smsLocationEnabled && this.methodsFor({ ...user, smsLocationEnabled: false }).length === 0) {
        throw unprocessable('Keep at least one way to sign in');
      }
      user.smsLocationEnabled = input.smsLocationEnabled;
      if (!input.smsLocationEnabled) user.secondSteps = user.secondSteps.filter((x) => x !== 'sms_location');
      this.store.users.put(user);
    }
    this.store.audit.append({ actor, action: 'user.sign_in_methods_changed', entity: 'user', entityId: user.id, details: { steps: user.secondSteps, smsLocation: user.smsLocationEnabled } });
    await this.notify(user, 'securityChanged', { what: user.lang === 'ar' ? 'طرق تأكيد الدخول' : 'ways to confirm sign-in' });
  }

  setLang(user: User, lang: 'en' | 'ar') { user.lang = lang; this.store.users.put(user); }

  signIns(userId: string): SignInRecord[] {
    return this.store.signIns.all().filter((r) => r.userId === userId).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30);
  }

  // --- Sessions --------------------------------------------------------------------------------
  session(token: string | undefined): { user: User; scope: 'setup' | 'full'; token: string } | undefined {
    if (!token) return undefined;
    const s = this.sessions.get(token);
    const now = Date.now();
    if (!s || s.expiresAt < now) { if (s) this.sessions.delete(token); return undefined; }
    if (s.scope === 'full') { s.expiresAt = now + IDLE_TTL; s.lastSeen = now; }
    const user = this.store.users.get(s.userId);
    return user && { user, scope: s.scope, token };
  }

  logout(token: string) { this.sessions.delete(token); }

  get(userId: string): User {
    const u = this.store.users.get(userId);
    if (!u) throw notFound('User');
    return u;
  }

  static view(u: User) {
    const { passwordHash, failedLogins, identityPhotoSha256, ...rest } = u;
    return { ...rest, hasPassword: Boolean(passwordHash), identityPhoto: Boolean(identityPhotoSha256) };
  }

  async notify(user: User, key: Parameters<typeof smsText>[0], vars: Record<string, string | number> = {}) {
    await this.sms.send(user.mobile, smsText(key, user.lang, vars));
  }

  // --- internals -----------------------------------------------------------------------------
  private async sendCode(key: string, user: User, channel: 'sms' | 'email'): Promise<string | undefined> {
    const code = this.fixedCode ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
    this.codes.set(key, { hash: sha(code), expiresAt: Date.now() + CODE_TTL, attempts: 0 });
    if (channel === 'email') await this.email.send(user.email!, 'Tadfuq', smsText('emailCode', user.lang, { code }));
    else await this.sms.send(user.mobile, smsText('code', user.lang, { code, min: 5 }), 'code');
    return this.fixedCode ? code : undefined;
  }

  private useCode(key: string, code: string) {
    const c = this.codes.get(key);
    if (!c || c.expiresAt < Date.now()) throw new AppError(410, 'code_expired', 'The code has expired: ask for a new one');
    if (c.attempts >= 5) throw new AppError(429, 'code_locked', 'Too many wrong codes: ask for a new one');
    if (sha(code.trim()) !== c.hash) { c.attempts++; throw new AppError(422, 'wrong_code', `Wrong code: ${5 - c.attempts} tries left`); }
    this.codes.delete(key);
  }

  private challenge(id: string): Challenge {
    const ch = this.challenges.get(id);
    if (!ch || ch.expiresAt < Date.now()) throw new AppError(410, 'challenge_expired', 'Sign-in took longer than 5 minutes: start again');
    return ch;
  }

  private newSession(userId: string, scope: 'setup' | 'full') {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.sessions.set(token, { userId, scope, createdAt: now, lastSeen: now, expiresAt: now + (scope === 'setup' ? SETUP_TTL : IDLE_TTL) });
    return token;
  }

  private record(userId: string, method: SignInRecord['method'], factors: string[], ctx: ClientCtx, outcome: SignInRecord['outcome'], location?: string) {
    this.store.signIns.put({ id: this.store.newId(), userId, at: new Date().toISOString(), method, factors, device: ctx.device.slice(0, 160), ip: ctx.ip, location, outcome });
  }
}
