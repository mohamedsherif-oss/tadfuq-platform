import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { AuthConfig } from '../config/index.js';
import type { KeyValue } from '../infra/kv.js';
import { AppError } from '../lib/errors.js';
import { can, CUSTOMER_ROLES, STAFF_ROLES, type Permission } from './permissions.js';

/** Who is calling. Built from a verified Keycloak token (or dev headers in development). */
export interface Principal {
  subject: string;                     // Keycloak user id; also the actor in the audit log
  realm: 'staff' | 'customers';
  username: string;
  /** Verified mobile (E.164), from Keycloak's phone_number claim. */
  phone?: string;
  roles: string[];
  /** Customer companies this user belongs to (SME ids). Staff: empty. */
  companies: string[];
  sessionId?: string;
  /** Factors Keycloak already checked (e.g. pwd, otp, webauthn). */
  amr: string[];
  /** True once the FRA Decision 140 second step is done for this session. */
  secondFactor: boolean;
}

declare module 'fastify' {
  interface FastifyRequest { principal?: Principal }
  interface FastifyContextConfig {
    /** Routes that anyone may call (health, public website forms). */
    public?: boolean;
    /** Customer routes that may run before the second step (the step-up itself, /me). */
    firstFactorOnly?: boolean;
  }
}

const unauthorized = (msg = 'Sign in first') => new AppError(401, 'unauthorized', msg);
export const forbidden = (msg: string) => new AppError(403, 'forbidden', msg);

/** Second factors Keycloak itself can satisfy (passkey, authenticator app). */
const STRONG_AMR = ['webauthn', 'hwk', 'otp', 'mfa'];

export function registerAuth(app: FastifyInstance, cfg: AuthConfig, kv: KeyValue) {
  const verifiers = cfg.mode === 'keycloak' ? {
    staff: keycloakVerifier(cfg, cfg.staffRealm),
    customers: keycloakVerifier(cfg, cfg.customerRealm),
  } : undefined;

  app.decorateRequest('principal', undefined);
  app.addHook('onRequest', async (req) => {
    if (req.routeOptions.config?.public) return;
    const p = verifiers ? await fromBearer(req, verifiers, cfg) : fromDevHeaders(req);
    if (p.realm === 'customers' && !p.secondFactor && p.sessionId) {
      p.secondFactor = (await kv.get(stepUpKey(p.sessionId))) === p.subject;
    }
    if (p.realm === 'customers' && !p.secondFactor && !req.routeOptions.config?.firstFactorOnly) {
      throw new AppError(401, 'second_factor_required', 'Confirm the second sign-in step to continue');
    }
    req.principal = p;
  });
}

export const stepUpKey = (sessionId: string) => `stepup:${sessionId}`;

/** The principal on an authenticated route. */
export function principalOf(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthorized();
  return req.principal;
}

/** Throws 403 unless the caller holds the permission (and, for customers, belongs to the company). */
export function authorize(req: FastifyRequest, permission: Permission, companyId?: string): Principal {
  const p = principalOf(req);
  if (!can(p.roles, permission, p.realm)) throw forbidden(`Your role can't do this (${permission})`);
  if (p.realm === 'customers' && companyId && !p.companies.includes(companyId)) {
    throw forbidden('You are not a user of this company');
  }
  return p;
}

type Verify = (token: string) => Promise<JWTPayload>;

function keycloakVerifier(cfg: AuthConfig, realm: string): Verify {
  const issuer = `${cfg.keycloakUrl.replace(/\/$/, '')}/realms/${realm}`;
  const jwks = createRemoteJWKSet(new URL(`${issuer}/protocol/openid-connect/certs`));
  return async (token) => (await jwtVerify(token, jwks, { issuer, audience: cfg.audience, algorithms: ['RS256', 'ES256', 'PS256'] })).payload;
}

async function fromBearer(req: FastifyRequest, v: Record<'staff' | 'customers', Verify>, cfg: AuthConfig): Promise<Principal> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw unauthorized();
  const token = header.slice(7);
  // The issuer says which realm the token claims to come from; it is then verified against that realm's keys only.
  let iss: string | undefined;
  try { iss = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()).iss; } catch { /* handled below */ }
  const realm: 'staff' | 'customers' | undefined = iss?.endsWith(`/realms/${cfg.staffRealm}`) ? 'staff'
    : iss?.endsWith(`/realms/${cfg.customerRealm}`) ? 'customers' : undefined;
  if (!realm) throw unauthorized('Unknown token issuer');
  let claims: JWTPayload;
  try { claims = await v[realm](token); } catch { throw unauthorized('Session expired or invalid: sign in again'); }
  return principalFromClaims(claims, realm);
}

export function principalFromClaims(c: JWTPayload, realm: 'staff' | 'customers'): Principal {
  const allowed: readonly string[] = realm === 'staff' ? STAFF_ROLES : CUSTOMER_ROLES;
  const realmRoles = ((c as { realm_access?: { roles?: string[] } }).realm_access?.roles ?? []).filter((r) => allowed.includes(r));
  const amr = (c.amr as string[] | undefined) ?? [];
  return {
    subject: String(c.sub),
    realm,
    username: String((c as { preferred_username?: string }).preferred_username ?? c.sub),
    phone: (c as { phone_number?: string }).phone_number,
    roles: realmRoles,
    companies: realm === 'customers' ? toList((c as { tadfuq_companies?: unknown }).tadfuq_companies) : [],
    sessionId: (c as { sid?: string }).sid,
    amr,
    // Staff sign in with password + authenticator app, enforced by the staff realm itself.
    secondFactor: realm === 'staff' || amr.some((a) => STRONG_AMR.includes(a)),
  };
}

const toList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : []);

/**
 * Development and tests only: trusts headers. x-actor (who), x-realm
 * (staff|customers, default staff), x-roles (comma list, default admin),
 * x-companies (comma list), x-session. Refused in production by loadConfig.
 */
function fromDevHeaders(req: FastifyRequest): Principal {
  const h = (n: string) => (typeof req.headers[n] === 'string' ? (req.headers[n] as string) : undefined);
  const realm = h('x-realm') === 'customers' ? 'customers' : 'staff';
  const list = (s?: string) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);
  const subject = h('x-actor') ?? 'anonymous';
  return {
    subject, realm, username: subject, phone: h('x-phone'),
    roles: list(h('x-roles')).length ? list(h('x-roles')) : realm === 'staff' ? ['admin'] : ['owner'],
    companies: list(h('x-companies')),
    sessionId: h('x-session'),
    amr: [],
    secondFactor: realm === 'staff' || h('x-second-factor') !== 'pending',
  };
}
