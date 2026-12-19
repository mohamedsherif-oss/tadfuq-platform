import Keycloak from 'keycloak-js';

/**
 * Sign-in for the two apps.
 *  - keycloak: the real thing. The portal uses the tadfuq-customers realm (client tadfuq-portal),
 *    the back office the tadfuq-staff realm (client tadfuq-backoffice); PKCE, tokens kept in memory.
 *  - dev: pick a demo persona; the API must run with AUTH_MODE=dev (it refuses this in production).
 */
export interface Auth {
  mode: 'dev' | 'keycloak';
  headers(): Promise<Record<string, string>>;
  signOut(): void;
  /** Keycloak session id: the API's second sign-in step is bound to it. */
  sessionId?: string;
  displayName?: string;
}

export interface DevPersona { subject: string; name: string; phone?: string; roles?: string[] }
const DEV_KEY = (realm: string) => `tadfuq.dev.${realm}`;

export function devPersona(realm: 'customers' | 'staff'): DevPersona | undefined {
  const raw = sessionStorage.getItem(DEV_KEY(realm));
  return raw ? (JSON.parse(raw) as DevPersona) : undefined;
}
export function setDevPersona(realm: 'customers' | 'staff', p: DevPersona | undefined) {
  if (p) sessionStorage.setItem(DEV_KEY(realm), JSON.stringify(p)); else sessionStorage.removeItem(DEV_KEY(realm));
}

export function devAuth(realm: 'customers' | 'staff', p: DevPersona, onSignOut: () => void): Auth {
  return {
    mode: 'dev',
    displayName: p.name,
    async headers() {
      const h: Record<string, string> = { 'x-actor': p.subject, 'x-realm': realm, 'x-name': p.name };
      if (p.phone) h['x-phone'] = p.phone;
      if (p.roles?.length) h['x-roles'] = p.roles.join(',');
      return h;
    },
    signOut() { setDevPersona(realm, undefined); onSignOut(); },
  };
}

/**
 * Keycloak sign-in. Staff go straight to the sign-in page; customers first see a welcome page
 * (sign in, or create an account), so the portal checks for an existing session without forcing one.
 */
export async function keycloakAuth(realm: 'customers' | 'staff'): Promise<{ auth?: Auth; login: () => void }> {
  const kc = new Keycloak({
    url: import.meta.env.VITE_KEYCLOAK_URL ?? 'http://localhost:8080',
    realm: realm === 'staff' ? 'tadfuq-staff' : 'tadfuq-customers',
    clientId: realm === 'staff' ? 'tadfuq-backoffice' : 'tadfuq-portal',
  });
  const signedIn = await kc.init({ onLoad: realm === 'staff' ? 'login-required' : 'check-sso', pkceMethod: 'S256', checkLoginIframe: false });
  const login = () => { void kc.login({ redirectUri: window.location.href.split('#')[0] }); };
  if (!signedIn) return { login };
  return {
    login,
    auth: {
      mode: 'keycloak',
      sessionId: kc.sessionId,
      displayName: (kc.tokenParsed as { name?: string } | undefined)?.name,
      async headers() {
        await kc.updateToken(30);
        return { authorization: `Bearer ${kc.token}` };
      },
      signOut() { void kc.logout({ redirectUri: window.location.origin }); },
    },
  };
}

export const authMode = (): 'dev' | 'keycloak' => (import.meta.env.VITE_AUTH_MODE === 'keycloak' ? 'keycloak' : 'dev');
