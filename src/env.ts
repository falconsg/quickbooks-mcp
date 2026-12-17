/**
 * Bindings, vars and secrets available to the Worker.
 * Values come from wrangler.jsonc (vars, bindings) and `wrangler secret put` (secrets).
 */
import type { AccountingVault } from './vault/durable-object';

export interface Env {
  /** KV namespace used by @cloudflare/workers-oauth-provider for clients, grants and tokens. */
  OAUTH_KV: KVNamespace;
  /** Durable Object holding the encrypted QuickBooks tokens, proposals, sessions and audit trail. */
  VAULT: DurableObjectNamespace<AccountingVault>;
  /** Optional Cloudflare rate limiting binding (see wrangler.jsonc "ratelimits"). */
  RATE_LIMITER?: RateLimit;

  /** Comma-separated Google accounts that may connect Claude (read and propose). */
  ALLOWED_EMAILS?: string;
  /** Optional Google Workspace domain whose users may connect Claude. */
  ALLOWED_DOMAIN?: string;
  /** Comma-separated Google accounts that may approve proposals and connect QuickBooks. */
  APPROVER_EMAILS?: string;

  /** "sandbox" or "production". Anything else is refused. */
  QB_ENVIRONMENT: string;
  /** The one QuickBooks company (realm) this server may talk to. */
  QB_REALM_ID: string;
  /** Approved proposals are posted only when this is "true". */
  POSTING_ENABLED?: string;
  /** Largest total, in dollars, that can be proposed. */
  MAX_AMOUNT?: string;

  /** Secrets. */
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  QB_CLIENT_ID: string;
  QB_CLIENT_SECRET: string;
  /** 32 random bytes, base64url. Encrypts QuickBooks tokens and sign-in cookies. */
  TOKEN_ENCRYPTION_KEY: string;
}

/** What we store in the grant after a successful sign-in. Exposed to the MCP handler as ctx.props. */
export interface AuthProps extends Record<string, unknown> {
  email: string;
  name?: string;
  hd?: string;
}

/** Minimal shape of the Workers rate limiting binding. */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}
