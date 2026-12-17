/**
 * Handles authenticated requests to /mcp (streamable HTTP).
 * workers-oauth-provider has already checked the access token and put the
 * signed-in user's props (see AuthProps) on ctx.props.
 */
import { createMcpHandler } from 'agents/mcp/server';
import { checkAllowed } from '../auth/allowlist';
import type { AuthProps, Env } from '../env';
import { consoleLogger } from '../log';
import { rateLimiterFor } from '../rate-limit';
import { buildServices } from '../services';
import { vaultFor } from '../vault/durable-object';
import { buildMcpServer } from './server';

export const MCP_PATH = '/mcp';

export const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props?: Partial<AuthProps> }).props;
    if (!props?.email) return new Response('Unauthorized', { status: 401 });
    const userEmail = props.email;

    // Re-check the list on every call, so removing someone takes effect at once.
    const decision = checkAllowed({ sub: '', email: userEmail, email_verified: true, hd: props.hd }, env);
    if (!decision.allowed) {
      console.log(JSON.stringify({ event: 'access_revoked', user: userEmail }));
      return new Response('Forbidden: this account is no longer allowed to use this server.', { status: 403 });
    }

    const { quickbooks, proposals } = buildServices(env, vaultFor(env));
    const handler = createMcpHandler(
      () =>
        buildMcpServer({
          quickbooks,
          proposals,
          approvalsUrl: `${new URL(request.url).origin}/approvals`,
          userEmail,
          rateLimit: rateLimiterFor(env.RATE_LIMITER),
          log: consoleLogger,
        }),
      { route: MCP_PATH },
    );
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
