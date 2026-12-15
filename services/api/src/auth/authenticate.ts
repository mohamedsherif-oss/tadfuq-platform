import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { AuthConfig } from '../config/index.js';
import type { KeyValue } from '../infra/kv.js';
import { AppError } from '../lib/errors.js';
import { BANK_PERMISSIONS, BUYER_PERMISSIONS, can, STAFF_ROLES, type BankPermission, type BuyerPermission, type Permission } from './permissions.js';

/** Who is calling. Built from a verified Keycloak token (or dev headers in development). */
export interface Principal {
  subject: string;                     // Keycloak user id; also the actor in the audit log
  realm: 'staff' | 'customers';
  username: string;
  name?: string;
  /** Verified mobile (E.164), from Keycloak's phone_number claim. */
  phone?: string;
  roles: string[];
  /** Customer companies this user belongs to (SME ids). Staff: empty. */
  companies: string[];
  /** Customer: role in each company, from Tadfuq's own records (company_users). */
  companyRoles: Record<string, string[]>;
  /** Buyer Portal: role at each buyer (counterparty id), from buyer_users. */
  buyerRoles: Record<string, string[]>;
  /** Partner Bank Portal: role at each partner bank, from bank_users. */
  bankRoles: Record<string, string[]>;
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

/** Looks up a customer user's active memberships: company id and role. */
export type MembershipLookup = (subject: string) => Promise<{ kind: 'sme' | 'buyer' | 'bank'; id: string; role: string }[]>;

export function registerAuth(app: FastifyInstance, cfg: AuthConfig, kv: KeyValue, memberships: MembershipLookup) {
  const verifiers = cfg.mode === 'keycloak' ? {
    staff: keycloakVerifier(cfg, cfg.staffRealm),
    customers: keycloakVerifier(cfg, cfg.customerRealm),
  } : undefined;

  app.decorateRequest('principal', undefined);
  app.addHook('onRequest', async (req) => {
    if (req.routeOptions.config?.public) return;
    const p = verifiers ? await fromBearer(req, verifiers, cfg) : fromDevHeaders(req);
    if (p.realm === 'customers') {
      // Tadfuq's records decide company access and roles. In dev mode headers may add test companies.
      for (const m of await memberships(p.subject)) {
        if (m.kind === 'buyer') { p.buyerRoles[m.id] = [m.role]; continue; }
        if (m.kind === 'bank') { p.bankRoles[m.id] = [m.role]; continue; }
        p.companyRoles[m.id] = [m.role];
        if (!p.companies.includes(m.id)) p.companies.push(m.id);
      }
    }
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

/** Buyer Portal: throws 403 unless the caller is a user of this buyer with a role that has the permission. */
export function authorizeBuyer(req: FastifyRequest, permission: BuyerPermission, counterpartyId: string): Principal {
  const p = principalOf(req);
  if (p.realm !== 'customers') throw forbidden('This is for buyer users');
  const roles = p.buyerRoles[counterpartyId];
  if (!roles) throw forbidden('You are not a user of this buyer');
  if (!roles.some((r) => (BUYER_PERMISSIONS[permission] as readonly string[]).includes(r))) throw forbidden(`Your role at this buyer can't do this (${permission})`);
  return p;
}

/** Partner Bank Portal: throws 403 unless the caller is a user of this bank with a role that has the permission. */
export function authorizeBank(req: FastifyRequest, permission: BankPermission, bankId: string): Principal {
  const p = principalOf(req);
  if (p.realm !== 'customers') throw forbidden('This is for partner bank users');
  const roles = p.bankRoles[bankId];
  if (!roles) throw forbidden('You are not a user of this bank');
  if (!roles.some((r) => (BANK_PERMISSIONS[permission] as readonly string[]).includes(r))) throw forbidden(`Your role at this bank can't do this (${permission})`);
  return p;
}

/** Throws 403 unless the caller holds the permission (and, for customers, belongs to the company). */
export function authorize(req: FastifyRequest, permission: Permission, companyId?: string): Principal {
  const p = principalOf(req);
  if (p.realm === 'customers') {
    if (!companyId) throw forbidden('This needs a company');
    if (!p.companies.includes(companyId)) throw forbidden('You are not a user of this company');
    if (!can(p.companyRoles[companyId] ?? [], permission, 'customers')) throw forbidden(`Your role in this company can't do this (${permission})`);
    return p;
  }
  if (!can(p.roles, permission, p.realm)) throw forbidden(`Your role can't do this (${permission})`);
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
  const allowed: readonly string[] = STAFF_ROLES;
  const realmRoles = ((c as { realm_access?: { roles?: string[] } }).realm_access?.roles ?? []).filter((r) => allowed.includes(r));
  const amr = (c.amr as string[] | undefined) ?? [];
  return {
    subject: String(c.sub),
    realm,
    username: String((c as { preferred_username?: string }).preferred_username ?? c.sub),
    name: (c as { name?: string }).name,
    phone: (c as { phone_number?: string }).phone_number,
    roles: realm === 'staff' ? realmRoles : [],
    companies: [],
    companyRoles: {},
    buyerRoles: {},
    bankRoles: {},
    sessionId: (c as { sid?: string }).sid,
    amr,
    // Staff sign in with password + authenticator app, enforced by the staff realm itself.
    secondFactor: realm === 'staff' || amr.some((a) => STRONG_AMR.includes(a)),
  };
}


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
  const roles = list(h('x-roles')).length ? list(h('x-roles')) : realm === 'staff' ? ['admin'] : ['owner'];
  const companies = realm === 'customers' ? list(h('x-companies')) : [];
  return {
    subject, realm, username: subject, name: h('x-name'), phone: h('x-phone'),
    roles: realm === 'staff' ? roles : [],
    companies,
    companyRoles: Object.fromEntries(companies.map((c) => [c, roles])),
    buyerRoles: {},
    bankRoles: {},
    sessionId: h('x-session'),
    amr: [],
    secondFactor: realm === 'staff' || h('x-second-factor') !== 'pending',
  };
}
