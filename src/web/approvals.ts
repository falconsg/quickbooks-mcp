/**
 * Routes for the approvals page. Every request needs a session whose email is on
 * the approver list right now; every change also needs the session's form token
 * and must come from this site.
 */
import { checkAllowed } from '../auth/allowlist';
import { randomToken, sameSecret, sha256 } from '../crypto';
import type { Env } from '../env';
import { authorizationUrl } from '../quickbooks/oauth';
import { connectCompany, disconnectCompany } from '../quickbooks/connection';
import { QuickBooksError } from '../quickbooks/errors';
import type { Services } from '../services';
import type { Vault } from '../vault/store';
import { approvalsPage } from './approvals-page';
import { clearCookie, openFlow, readCookie, redirect, setCookie, startFlow } from './cookies';
import { htmlResponse, messagePage } from './html';

const SESSION_COOKIE = '__Host-session';
const SESSION_SECONDS = 8 * 3600;
const MAX_FORM_BYTES = 4096;

const MESSAGES: Record<string, string> = {
  rejected: 'Rejected. Nothing was posted.',
  resolved: 'Thanks, that is settled.',
  connected: 'QuickBooks is connected.',
  disconnected: 'QuickBooks is disconnected.',
  revoke_unconfirmed: 'The connection was removed here, but Intuit did not confirm. Also remove the app in QuickBooks under Apps.',
  connect_failed: 'QuickBooks could not be connected. Please try again.',
  gone: 'That proposal was already decided.',
};

export const isApprover = (email: string, env: Env) =>
  checkAllowed({ sub: '', email, email_verified: true }, { ALLOWED_EMAILS: env.APPROVER_EMAILS }).allowed;

/** Start a browser session. Only the hash of the session id is stored. */
export async function createSession(vault: Vault, email: string, now = Date.now()): Promise<string> {
  const id = randomToken();
  await vault.createSession(await sha256(id), email.toLowerCase(), randomToken(), now + SESSION_SECONDS * 1000, now);
  return setCookie(SESSION_COOKIE, id, SESSION_SECONDS);
}

interface Session {
  idHash: string;
  email: string;
  csrf: string;
}

async function currentSession(request: Request, env: Env, vault: Vault): Promise<Session | null> {
  const id = readCookie(request, SESSION_COOKIE);
  if (!id) return null;
  const idHash = await sha256(id);
  const session = await vault.session(idHash, Date.now());
  return session && isApprover(session.email, env) ? { ...session, idHash } : null;
}

async function checkedForm(request: Request, session: Session): Promise<FormData | null> {
  if (request.headers.get('Origin') !== new URL(request.url).origin) return null;
  if (Number(request.headers.get('Content-Length') ?? Number.NaN) > MAX_FORM_BYTES) return null;
  const form = await request.formData();
  return (await sameSecret(String(form.get('csrf') ?? ''), session.csrf)) ? form : null;
}

const back = (message?: string) => redirect(`/approvals${message ? `?m=${message}` : ''}`);

export const APPROVAL_PATHS = [
  '/approvals', '/approvals/decide', '/approvals/resolve', '/quickbooks/connect', '/quickbooks/callback',
  '/quickbooks/disconnect', '/logout',
];

export async function handleApprovals(request: Request, env: Env, services: Services): Promise<Response> {
  const { vault } = services;
  const url = new URL(request.url);
  const session = await currentSession(request, env, vault);
  if (!session) return redirect('/login');

  if (request.method === 'GET') {
    if (url.pathname === '/approvals') return show(env, services, session, MESSAGES[url.searchParams.get('m') ?? '']);
    if (url.pathname === '/quickbooks/callback') return quickBooksCallback(request, env, services, session);
    return back();
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const form = await checkedForm(request, session);
  if (!form) {
    return messagePage('Please try again', 'This form has expired. Nothing was changed.', 403, { href: '/approvals', label: 'Back to approvals' });
  }
  const id = String(form.get('id') ?? '');
  const decision = form.get('decision');

  switch (url.pathname) {
    case '/approvals/decide': {
      if (decision === 'reject') return back((await services.proposals.reject(id, session.email)) ? 'rejected' : 'gone');
      if (decision !== 'approve') return back();
      const result = await services.proposals.approve(id, session.email);
      const message = result.outcome === 'posted' ? `Posted to QuickBooks as record ${result.recordId}.` : result.message;
      return show(env, services, session, message);
    }
    case '/approvals/resolve': {
      if (decision !== 'found' && decision !== 'missing') return back();
      const done = await services.proposals.resolveUncertain(id, decision === 'found', session.email);
      return done ? back('resolved') : show(env, services, session, 'It is still being posted. Wait two minutes, then try again.');
    }
    case '/quickbooks/connect': {
      const flow = await startFlow(env, `quickbooks:${session.idHash}`);
      return redirect(authorizationUrl(env, `${url.origin}/quickbooks/callback`, flow.state), [flow.cookie]);
    }
    case '/quickbooks/disconnect': {
      const revoked = await disconnectCompany(env, vault, services.fetcher);
      await vault.addAudit(Date.now(), session.email, 'disconnected QuickBooks', null);
      return back(revoked ? 'disconnected' : 'revoke_unconfirmed');
    }
    case '/logout':
      await vault.endSession(session.idHash);
      return redirect('/', [clearCookie(SESSION_COOKIE)]);
    default:
      return back();
  }
}

async function show(env: Env, services: Services, session: Session, message?: string): Promise<Response> {
  const [connection, proposals, audit] = await Promise.all([
    services.vault.connection(),
    services.proposals.list(),
    services.vault.audit(30),
  ]);
  return htmlResponse(
    approvalsPage({
      email: session.email,
      csrf: session.csrf,
      environment: env.QB_ENVIRONMENT,
      connection: connection.status,
      postingEnabled: services.proposals.postingEnabled,
      proposals,
      audit,
      message,
    }),
  );
}

async function quickBooksCallback(request: Request, env: Env, services: Services, session: Session): Promise<Response> {
  const url = new URL(request.url);
  const params = url.searchParams;
  const flow = await openFlow(request, env, `quickbooks:${session.idHash}`);
  const code = params.get('code');
  // Always leave this URL at once: it carries a one-time code.
  if (!flow || !code) return redirect('/approvals?m=connect_failed', [clearCookie(flow?.cookieName)]);
  try {
    await connectCompany(
      env,
      services.vault,
      { code, realmId: params.get('realmId') ?? '', redirectUri: `${url.origin}/quickbooks/callback` },
      services.fetcher,
    );
    await services.vault.addAudit(Date.now(), session.email, 'connected QuickBooks', null);
    return redirect('/approvals?m=connected', [clearCookie(flow.cookieName)]);
  } catch (error) {
    console.error(JSON.stringify({ event: 'connect_failed', code: error instanceof QuickBooksError ? error.code : 'unknown' }));
    return redirect('/approvals?m=connect_failed', [clearCookie(flow.cookieName)]);
  }
}
