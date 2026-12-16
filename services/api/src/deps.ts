import { MockAccounting, OdooAccounting, type AccountingSystem } from './adapters/accounting.js';
import { MockBureau } from './adapters/bureau.js';
import { MockEmail } from './adapters/email.js';
import { MockESignature } from './adapters/esign.js';
import { MockInsurer } from './adapters/insurance.js';
import { KeycloakDirectory, MockDirectory, type UserDirectory } from './adapters/directory.js';
import { HttpEtaClient, MockEtaClient, SimulatedEtaClient } from './adapters/eta.js';
import { HttpForecastClient } from './adapters/forecast.js';
import { InMemoryFactoringRegistry } from './adapters/fra-registry.js';
import { MockIdentityProvider } from './adapters/identity.js';
import { FineractLoanCore, MockLoanCore, type LoanCore } from './adapters/loan-core.js';
import { MockPaymentProvider, MockScreeningProvider } from './adapters/payments.js';
import { CequensSms, MockSms, type SmsSender } from './adapters/sms.js';
import { EncryptedStorage, LocalDiskStorage, MemoryStorage } from './adapters/storage.js';
import type { Deps } from './app.js';
import { loadConfig, type AppConfig } from './config/index.js';
import { migrate } from './db/migrate.js';
import { MemoryKeyValue, RedisKeyValue, type KeyValue } from './infra/kv.js';
import { isoDate } from './lib/dates.js';
import { FieldCipher } from './lib/secrets.js';
import { PgStore } from './repositories/pg-store.js';
import { createInMemoryStore, type Store } from './repositories/store.js';

/** Builds every dependency from configuration: real systems where configured, mocks otherwise. */
export async function createDeps(config: AppConfig = loadConfig(), env: NodeJS.ProcessEnv = process.env): Promise<Deps> {
  let store: Store;
  if (config.store === 'postgres') {
    if (!config.databaseUrl) throw new Error('STORE=postgres needs DATABASE_URL');
    if (config.migrateOnStart) await migrate(config.databaseUrl, undefined, (m) => console.log(`[migrate] ${m}`));
    store = PgStore.connect(config.databaseUrl, new FieldCipher(config.fieldKey));
  } else {
    store = createInMemoryStore();
  }
  const kv: KeyValue = config.redisUrl ? new RedisKeyValue(config.redisUrl) : new MemoryKeyValue();

  return {
    config,
    store,
    kv,
    eta: config.eta.mode === 'live' ? new HttpEtaClient(config.eta.identityBaseUrl, config.eta.apiBaseUrl)
      : config.eta.mode === 'simulated' ? new SimulatedEtaClient() : new MockEtaClient(),
    registry: new InMemoryFactoringRegistry(),
    loanCore: loanCoreFrom(env),
    payments: new MockPaymentProvider(),
    screening: new MockScreeningProvider(),
    forecast: new HttpForecastClient(config.forecastServiceUrl),
    sms: smsFrom(env, config),
    identity: new MockIdentityProvider(),
    directory: directoryFrom(env, config),
    bureau: new MockBureau(),
    esign: new MockESignature(),
    email: new MockEmail(),            // email service hosted in Egypt: to be chosen       // Valify / Digified adapter arrives with the contract
    insurer: new MockInsurer(config.credit.operations.insurancePremiumBps),          // I-Score adapter arrives with the membership contract
    accounting: accountingFrom(env, config),
    storage: new EncryptedStorage(config.documentDir ? new LocalDiskStorage(config.documentDir) : new MemoryStorage(), new FieldCipher(config.fieldKey)),
    today: () => isoDate(new Date()),
    close: async () => { await store.close(); await kv.close(); },
  };
}

function loanCoreFrom(env: NodeJS.ProcessEnv): LoanCore {
  if (env.LOAN_CORE !== 'fineract') return new MockLoanCore();
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`LOAN_CORE=fineract needs ${k}`); return v; };
  return new FineractLoanCore({
    baseUrl: need('FINERACT_URL'),
    tenant: env.FINERACT_TENANT ?? 'default',
    username: need('FINERACT_USERNAME'),
    password: need('FINERACT_PASSWORD'),
    officeId: Number(env.FINERACT_OFFICE_ID ?? 1),
    productIds: { factoring: Number(need('FINERACT_FACTORING_PRODUCT_ID')), supplier_finance: Number(need('FINERACT_SUPPLIER_FINANCE_PRODUCT_ID')) },
    discountChargeId: Number(need('FINERACT_DISCOUNT_CHARGE_ID')),
    feeChargeId: Number(need('FINERACT_FEE_CHARGE_ID')),
  });
}

function smsFrom(env: NodeJS.ProcessEnv, config: AppConfig): SmsSender {
  if (env.CEQUENS_TOKEN) return new CequensSms(env.CEQUENS_URL ?? 'https://apis.cequens.com', env.CEQUENS_TOKEN, env.SMS_SENDER ?? 'Tadfuq');
  if (config.env === 'production') throw new Error('Production needs an SMS provider (CEQUENS_TOKEN)');
  return new MockSms();
}

function directoryFrom(env: NodeJS.ProcessEnv, config: AppConfig): UserDirectory {
  if (env.KEYCLOAK_ADMIN_CLIENT_SECRET) {
    return new KeycloakDirectory(config.auth.keycloakUrl, config.auth.customerRealm, env.KEYCLOAK_ADMIN_CLIENT_ID ?? 'tadfuq-api-admin', env.KEYCLOAK_ADMIN_CLIENT_SECRET);
  }
  if (config.env === 'production') throw new Error('Production needs KEYCLOAK_ADMIN_CLIENT_SECRET to create customer accounts');
  return new MockDirectory();
}

function accountingFrom(env: NodeJS.ProcessEnv, config: AppConfig): AccountingSystem {
  if (!env.ODOO_URL) {
    if (config.env === 'production') throw new Error('Production needs the Odoo general ledger (ODOO_URL)');
    return new MockAccounting();
  }
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`ODOO_URL needs ${k}`); return v; };
  return new OdooAccounting({
    url: env.ODOO_URL, db: need('ODOO_DB'), username: need('ODOO_USERNAME'), apiKey: need('ODOO_API_KEY'),
    journalCode: config.accounting.journalCode, salesJournalCode: config.accounting.salesJournalCode, etaUuidField: env.ODOO_ETA_UUID_FIELD,
  });
}
