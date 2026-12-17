/** Intuit OAuth 2.0: authorization URL, code exchange, refresh and revoke. */
import { defaultFetcher, type Fetcher, limitedJson } from '../http';
import { QuickBooksError } from './errors';

export const INTUIT = {
  authorize: 'https://appcenter.intuit.com/connect/oauth2',
  token: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
  revoke: 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke',
} as const;

export interface IntuitClient {
  QB_CLIENT_ID: string;
  QB_CLIENT_SECRET: string;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  refreshExpiresAt: number;
}

const failure = (reason: string) => new QuickBooksError('sign_in_failed', `QuickBooks sign-in failed: ${reason}`, true);

const basicAuth = (client: IntuitClient) => `Basic ${btoa(`${client.QB_CLIENT_ID}:${client.QB_CLIENT_SECRET}`)}`;

export function authorizationUrl(client: IntuitClient, redirectUri: string, state: string): string {
  const url = new URL(INTUIT.authorize);
  url.search = new URLSearchParams({
    client_id: client.QB_CLIENT_ID,
    response_type: 'code',
    scope: 'com.intuit.quickbooks.accounting',
    redirect_uri: redirectUri,
    state,
  }).toString();
  return url.href;
}

export type Grant =
  | { grant_type: 'authorization_code'; code: string; redirect_uri: string }
  | { grant_type: 'refresh_token'; refresh_token: string };

/**
 * Never retry this blindly. A timeout can happen after Intuit used up the code or
 * rotated the refresh token, so callers serialize refreshes and save the newest
 * tokens before making another request.
 */
export async function requestTokens(
  client: IntuitClient,
  grant: Grant,
  fetcher: Fetcher = defaultFetcher,
  now = Date.now(),
): Promise<Tokens> {
  let response: Response;
  try {
    response = await fetcher(INTUIT.token, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: basicAuth(client),
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ ...grant }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw failure('no answer from Intuit');
  }
  let data: Record<string, unknown>;
  try {
    data = await limitedJson(response);
  } catch {
    throw failure('unreadable answer from Intuit');
  }
  if (!response.ok) {
    const known = ['invalid_grant', 'invalid_client', 'invalid_request'].includes(String(data.error));
    throw failure(known ? String(data.error) : `HTTP ${response.status}`);
  }
  const seconds = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : null);
  const accessFor = seconds(data.expires_in);
  const refreshFor = seconds(data.x_refresh_token_expires_in);
  if (typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string' || !accessFor || !refreshFor) {
    throw failure('unexpected answer from Intuit');
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    accessExpiresAt: now + accessFor * 1000,
    refreshExpiresAt: now + refreshFor * 1000,
  };
}

export async function revokeToken(client: IntuitClient, token: string, fetcher: Fetcher = defaultFetcher): Promise<boolean> {
  try {
    const response = await fetcher(INTUIT.revoke, {
      method: 'POST',
      redirect: 'manual',
      headers: { Authorization: basicAuth(client), Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}
