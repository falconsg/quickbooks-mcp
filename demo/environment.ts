/** Run the real server code on a laptop: SQLite in memory, the made-up company, no accounts and no keys. */
import { DatabaseSync } from 'node:sqlite';
import type { Env } from '../src/env';
import { randomToken } from '../src/crypto';
import { connectCompany } from '../src/quickbooks/connection';
import { buildServices, type Services } from '../src/services';
import { type Sql, type Vault, VaultStore } from '../src/vault/store';
import { DEMO_REALM, FakeQuickBooks } from './fake-quickbooks';

export const DEMO_PERSON = 'owner@example.com';

/** Node's SQLite behind the small interface VaultStore needs. */
function nodeSql(): Sql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...values) {
      if (/^\s*CREATE TABLE/.test(query)) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.prepare(query).all(...values) as Record<string, any>[];
      return { toArray: () => rows };
    },
  };
}

/** In production these calls cross into a Durable Object, so here they return promises too. */
export function memoryVault(): Vault {
  const store = new VaultStore(nodeSql());
  return new Proxy({} as Vault, {
    get: (_, method: keyof VaultStore) =>
      method in store ? async (...args: unknown[]) => (store[method] as (...a: unknown[]) => unknown)(...args) : undefined,
  });
}

export interface DemoEnvironment {
  env: Env;
  vault: Vault;
  books: FakeQuickBooks;
  services: Services;
}

export async function demoEnvironment(overrides: Partial<Env> = {}): Promise<DemoEnvironment> {
  const vault = memoryVault();
  const books = new FakeQuickBooks();
  const env = {
    OAUTH_KV: {} as KVNamespace,
    VAULT: { getByName: () => vault } as unknown as Env['VAULT'],
    ALLOWED_EMAILS: DEMO_PERSON,
    APPROVER_EMAILS: DEMO_PERSON,
    QB_ENVIRONMENT: 'sandbox',
    QB_REALM_ID: DEMO_REALM,
    POSTING_ENABLED: 'true',
    MAX_AMOUNT: '10000',
    GOOGLE_CLIENT_ID: 'not-used',
    GOOGLE_CLIENT_SECRET: 'not-used',
    QB_CLIENT_ID: 'not-used',
    QB_CLIENT_SECRET: 'not-used',
    TOKEN_ENCRYPTION_KEY: randomToken(),
    ...overrides,
  } satisfies Env;
  await connectCompany(env, vault, { code: 'demo', realmId: DEMO_REALM, redirectUri: 'http://localhost/quickbooks/callback' }, books.fetch);
  return { env, vault, books, services: buildServices(env, vault, books.fetch) };
}
