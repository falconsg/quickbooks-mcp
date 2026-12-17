/**
 * The stored connection to one QuickBooks company.
 *
 * Tokens are sealed (AES-256-GCM) before they reach storage. Intuit rotates the
 * refresh token, so two refreshes at once could lose the connection. A lease in
 * the Durable Object lets one request refresh while the others wait.
 */
import { randomToken, seal, unseal } from '../crypto';
import type { Env } from '../env';
import { defaultFetcher, type Fetcher } from '../http';
import type { Vault } from '../vault/store';
import { QuickBooksError } from './errors';
import { requestTokens, revokeToken, type Tokens } from './oauth';

export type QuickBooksConfig = Pick<
  Env,
  'QB_CLIENT_ID' | 'QB_CLIENT_SECRET' | 'QB_ENVIRONMENT' | 'QB_REALM_ID' | 'TOKEN_ENCRYPTION_KEY'
>;

interface SavedConnection extends Tokens {
  realmId: string;
  environment: string;
}

const PURPOSE = 'quickbooks-tokens';
const API_ORIGINS: Record<string, string> = {
  sandbox: 'https://sandbox-quickbooks.api.intuit.com',
  production: 'https://quickbooks.api.intuit.com',
};

export function apiBase(config: QuickBooksConfig): string {
  const origin = API_ORIGINS[config.QB_ENVIRONMENT];
  if (!origin) throw new QuickBooksError('bad_config', 'QB_ENVIRONMENT must be sandbox or production', true);
  if (!/^\d+$/.test(config.QB_REALM_ID ?? '')) throw new QuickBooksError('bad_config', 'QB_REALM_ID is not set', true);
  return `${origin}/v3/company/${config.QB_REALM_ID}`;
}

/** Which company a proposal belongs to, e.g. "sandbox:1234". */
export const companyKey = (config: QuickBooksConfig) => `${config.QB_ENVIRONMENT}:${config.QB_REALM_ID}`;

const reconnect = () =>
  new QuickBooksError('not_connected', 'QuickBooks is not connected. An approver can connect it on the approvals page.', true);

/** Finish "Connect QuickBooks": swap the code for tokens and store them. */
export async function connectCompany(
  config: QuickBooksConfig,
  vault: Vault,
  callback: { code: string; realmId: string; redirectUri: string },
  fetcher: Fetcher = defaultFetcher,
): Promise<void> {
  apiBase(config);
  if (callback.realmId !== config.QB_REALM_ID) {
    throw new QuickBooksError('wrong_company', 'That is not the QuickBooks company this server is set up for.', true);
  }
  const lease = randomToken();
  const locked = await vault.beginConnectionChange('connect', lease, Date.now());
  if (!locked) throw new QuickBooksError('busy', 'QuickBooks is already connected, or a connection is in progress.', true);
  try {
    const tokens = await requestTokens(
      config,
      { grant_type: 'authorization_code', code: callback.code, redirect_uri: callback.redirectUri },
      fetcher,
    );
    await save(config, vault, lease, locked.revision, tokens);
  } catch (error) {
    await vault.finishConnectionChange(lease, locked.revision, null, 'needs_reconnect', Date.now());
    throw error;
  }
}

async function save(config: QuickBooksConfig, vault: Vault, lease: string, revision: number, tokens: Tokens) {
  const saved: SavedConnection = { ...tokens, realmId: config.QB_REALM_ID, environment: config.QB_ENVIRONMENT };
  const data = await seal(saved, config.TOKEN_ENCRYPTION_KEY, PURPOSE);
  if (!(await vault.finishConnectionChange(lease, revision, data, 'connected', Date.now()))) {
    throw new QuickBooksError('busy', 'The QuickBooks connection changed while signing in. Try again.', true);
  }
}

const REFRESH_WAITS_MS = [250, 500, 1000, 2000];

/** A valid access token, refreshed when it has under a minute left. */
export async function getAccessToken(
  config: QuickBooksConfig,
  vault: Vault,
  fetcher: Fetcher = defaultFetcher,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const now = Date.now();
    const connection = await vault.connection();
    if (connection.status !== 'connected' || !connection.data) throw reconnect();
    const saved = await unseal<SavedConnection>(connection.data, config.TOKEN_ENCRYPTION_KEY, PURPOSE);
    if (saved.realmId !== config.QB_REALM_ID || saved.environment !== config.QB_ENVIRONMENT) throw reconnect();
    if (saved.accessExpiresAt > now + 60_000) return saved.accessToken;

    const lease = randomToken();
    const locked = await vault.beginConnectionChange('refresh', lease, now);
    if (locked) return refresh(config, vault, lease, locked, fetcher);
    if (attempt >= REFRESH_WAITS_MS.length) {
      throw new QuickBooksError('busy', 'QuickBooks sign-in is being refreshed. Try again in a moment.', true);
    }
    await new Promise((resolve) => setTimeout(resolve, REFRESH_WAITS_MS[attempt]));
  }
}

async function refresh(
  config: QuickBooksConfig,
  vault: Vault,
  lease: string,
  locked: { data: string | null; revision: number },
  fetcher: Fetcher,
): Promise<string> {
  try {
    // Use the tokens that came with the lease, not the copy read before it.
    const latest = await unseal<SavedConnection>(String(locked.data), config.TOKEN_ENCRYPTION_KEY, PURPOSE);
    if (latest.refreshExpiresAt <= Date.now()) throw reconnect();
    const tokens = await requestTokens(config, { grant_type: 'refresh_token', refresh_token: latest.refreshToken }, fetcher);
    await save(config, vault, lease, locked.revision, tokens);
    return tokens.accessToken;
  } catch (error) {
    // The old refresh token may already be used up, so never retry it silently.
    await vault.finishConnectionChange(lease, locked.revision, locked.data, 'needs_reconnect', Date.now());
    throw error;
  }
}

/** Forget the tokens first, then ask Intuit to revoke them. Returns whether Intuit confirmed. */
export async function disconnectCompany(config: QuickBooksConfig, vault: Vault, fetcher: Fetcher = defaultFetcher): Promise<boolean> {
  const old = await vault.disconnect();
  if (!old.data) return true;
  const saved = await unseal<SavedConnection>(old.data, config.TOKEN_ENCRYPTION_KEY, PURPOSE);
  return revokeToken(config, saved.refreshToken, fetcher);
}
