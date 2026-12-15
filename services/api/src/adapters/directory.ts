// User directory: Keycloak's admin API for the customer realm. The API uses a
// confidential client with a service account that may only create and view
// users (realm-management: manage-users, view-users). Passwords go straight to
// Keycloak, which applies the realm's password policy; Tadfuq never stores them.

export interface NewCustomerUser {
  phone: string;                    // E.164, also the username
  fullName: string;
  email?: string;
  password: string;
  locale?: 'en' | 'ar';
}

export class DirectoryError extends Error {
  constructor(readonly code: 'exists' | 'weak_password' | 'invalid' | 'unavailable', message: string) { super(message); }
}

export interface UserDirectory {
  createCustomer(u: NewCustomerUser): Promise<{ subject: string }>;
  findCustomerByPhone(phone: string): Promise<{ subject: string } | undefined>;
}

export class KeycloakDirectory implements UserDirectory {
  private token?: { value: string; expiresAt: number };
  constructor(
    private readonly baseUrl: string,
    private readonly realm: string,
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly http: typeof fetch = fetch,
  ) {}

  async createCustomer(u: NewCustomerUser) {
    const [firstName, ...rest] = u.fullName.trim().split(/\s+/);
    const res = await this.admin('POST', '/users', {
      username: usernameFor(u.phone), enabled: true, email: u.email, emailVerified: false,
      firstName, lastName: rest.join(' ') || firstName,
      attributes: { phone_number: [u.phone], ...(u.locale ? { locale: [u.locale] } : {}) },
      credentials: [{ type: 'password', value: u.password, temporary: false }],
    });
    if (res.status === 409) throw new DirectoryError('exists', 'An account with this mobile number or email already exists');
    if (res.status === 400) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; error_description?: string; errorMessage?: string };
      const msg = body.error_description ?? body.errorMessage ?? body.error ?? 'Invalid user details';
      throw new DirectoryError(/password/i.test(`${body.error} ${msg}`) ? 'weak_password' : 'invalid', msg);
    }
    if (res.status !== 201) throw new DirectoryError('unavailable', `Keycloak returned HTTP ${res.status}`);
    const id = res.headers.get('location')?.split('/').pop();
    if (!id) throw new DirectoryError('unavailable', 'Keycloak did not return the new user id');
    return { subject: id };
  }

  async findCustomerByPhone(phone: string) {
    const res = await this.admin('GET', `/users?username=${encodeURIComponent(usernameFor(phone))}&exact=true`);
    if (!res.ok) throw new DirectoryError('unavailable', `Keycloak returned HTTP ${res.status}`);
    const users = (await res.json()) as { id: string }[];
    return users[0] ? { subject: users[0].id } : undefined;
  }

  private async admin(method: string, path: string, body?: unknown): Promise<Response> {
    return this.http(`${this.baseUrl.replace(/\/$/, '')}/admin/realms/${this.realm}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 30_000) return this.token.value;
    const res = await this.http(`${this.baseUrl.replace(/\/$/, '')}/realms/${this.realm}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.clientId, client_secret: this.clientSecret }),
    });
    if (!res.ok) throw new DirectoryError('unavailable', `Keycloak service login failed: HTTP ${res.status}`);
    const b = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: b.access_token, expiresAt: Date.now() + b.expires_in * 1000 };
    return b.access_token;
  }
}

/** Keycloak usernames: the mobile number without "+" (e.g. 201001234567). */
export const usernameFor = (phone: string) => phone.replace(/^\+/, '');

export class MockDirectory implements UserDirectory {
  readonly users = new Map<string, NewCustomerUser & { subject: string }>();
  async createCustomer(u: NewCustomerUser) {
    if (this.users.has(u.phone)) throw new DirectoryError('exists', 'An account with this mobile number already exists');
    // Mirrors the realm policy: at least 10 characters, not the username.
    if (u.password.length < 10) throw new DirectoryError('weak_password', 'Invalid password: minimum length 10.');
    if (u.password.includes(usernameFor(u.phone))) throw new DirectoryError('weak_password', 'Invalid password: must not be equal to the username.');
    const subject = `kc-${usernameFor(u.phone)}`;
    this.users.set(u.phone, { ...u, subject });
    return { subject };
  }
  async findCustomerByPhone(phone: string) {
    const u = this.users.get(phone);
    return u ? { subject: u.subject } : undefined;
  }
}
