/** Everything that is not /mcp or a token endpoint: connecting Claude, signing in, and approving. */
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { googleHandler } from '../auth/google-handler';
import type { Env } from '../env';
import { buildServices } from '../services';
import { vaultFor } from '../vault/durable-object';
import { APPROVAL_PATHS, handleApprovals } from './approvals';
import { messagePage } from './html';
import { handleLogin } from './login';

const REQUIRED = [
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'QB_CLIENT_ID', 'QB_CLIENT_SECRET', 'TOKEN_ENCRYPTION_KEY', 'QB_REALM_ID',
] as const;

/** Names of settings that are missing or clearly not a value, such as a pasted command. Names only, never values. */
export const missingSettings = (env: Env): string[] => REQUIRED.filter((name) => !env[name]?.trim() || /\s|REPLACE_WITH/.test(env[name].trim()));

type HandlerEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

export const webHandler = {
  async fetch(request: Request, env: HandlerEnv, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/authorize' || pathname === '/callback') return googleHandler.fetch!(request as never, env, ctx);
    try {
      const missing = missingSettings(env);
      if (missing.length && pathname !== '/') {
        return messagePage('Setup is not finished', `These settings are missing or not valid: ${missing.join(', ')}.`, 503);
      }
      if (pathname === '/' && request.method === 'GET') {
        return messagePage(
          'QuickBooks for Claude',
          'Add the /mcp address of this server as a custom connector in Claude. Proposals are approved on the approvals page.',
          200,
          { href: '/approvals', label: 'Open approvals' },
        );
      }
      if ((pathname === '/login' || pathname === '/login/callback') && request.method === 'GET') {
        return await handleLogin(request, env, vaultFor(env));
      }
      if (APPROVAL_PATHS.includes(pathname)) return await handleApprovals(request, env, buildServices(env, vaultFor(env)));
      return new Response('Not found', { status: 404 });
    } catch (error) {
      console.error(JSON.stringify({ event: 'page_error', path: pathname, message: error instanceof Error ? error.message : 'unknown' }));
      return messagePage('Something went wrong', 'The page could not be loaded. The server log has details.', 500, {
        href: '/approvals',
        label: 'Back to approvals',
      });
    }
  },
};
