import { describe, expect, it } from 'vitest';
import { KeycloakDirectory } from '../src/adapters/directory.js';

// Against a running Keycloak with infra/keycloak/realms imported:
//   TEST_KEYCLOAK_URL=http://localhost:8080 npm test
const KC = process.env.TEST_KEYCLOAK_URL;

describe.skipIf(!KC)('Keycloak user directory (live)', () => {
  it('creates customers through the service account, applying the realm password policy', async () => {
    const dir = new KeycloakDirectory(KC!, 'tadfuq-customers', 'tadfuq-api-admin', process.env.KC_API_ADMIN_SECRET ?? 'dev-only-api-admin-secret');
    const phone = `+2010${String(Date.now()).slice(-8)}`;
    await expect(dir.createCustomer({ phone, fullName: 'Test User', password: 'short' })).rejects.toMatchObject({ code: 'weak_password' });
    const { subject } = await dir.createCustomer({ phone, fullName: 'Test User', email: `${phone.slice(1)}@example.test`, password: 'Nile river at dawn 2026', locale: 'ar' });
    expect(subject).toMatch(/^[0-9a-f-]{36}$/);
    expect(await dir.findCustomerByPhone(phone)).toEqual({ subject });
    await expect(dir.createCustomer({ phone, fullName: 'Test User', password: 'Nile river at dawn 2026' })).rejects.toMatchObject({ code: 'exists' });
    expect(await dir.findCustomerByPhone('+201000000000')).toBeUndefined();
  });
});
