/**
 * The built Worker in Cloudflare's own runtime (workerd, through Miniflare), with
 * a real Durable Object and KV. Only Google and Intuit are replaced.
 *
 *   connect QuickBooks -> connect Claude over OAuth -> propose -> approve -> read back
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const ORIGIN = 'https://books.example.com';
const REALM = '1000000000000001';
const OWNER = 'owner@example.com';
const created = new Map(); // request id -> record
const tables = {
  Account: [
    { Id: '35', FullyQualifiedName: 'Checking', AccountType: 'Bank', Active: true },
    { Id: '61', FullyQualifiedName: 'Vehicle Fuel', AccountType: 'Expense', Active: true },
  ],
};
let mf;

async function outside(request) {
  const url = new URL(request.url);
  if (url.href === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'google' });
  if (url.href === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json({ sub: '1', email: OWNER, email_verified: true });
  if (url.pathname === '/oauth2/v1/tokens/bearer') {
    return Response.json({ access_token: 'qb', refresh_token: 'qbr', expires_in: 3600, x_refresh_token_expires_in: 99999, token_type: 'bearer' });
  }
  if (url.origin === 'https://sandbox-quickbooks.api.intuit.com') {
    if (request.method === 'POST') {
      const body = await request.json();
      const record = { ...body, Id: '200', TotalAmt: body.Line[0].Amount };
      created.set(url.searchParams.get('requestid'), record);
      return Response.json({ Purchase: record });
    }
    if (url.pathname.endsWith('/query')) {
      const type = /FROM (\w+)/.exec(url.searchParams.get('query'))[1];
      return Response.json({ QueryResponse: { [type]: tables[type] ?? [] } });
    }
    if (url.pathname.endsWith('/purchase/200')) return Response.json({ Purchase: [...created.values()][0] });
  }
  return new Response('unexpected request in test', { status: 500 });
}

before(() => {
  assert.ok(readdirSync('dist').includes('index.js'), 'run npm run build:check first');
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: 'dist/index.js',
      compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      durableObjects: { VAULT: { className: 'AccountingVault', useSQLite: true } },
      kvNamespaces: ['OAUTH_KV'],
      bindings: {
        ALLOWED_EMAILS: OWNER,
        APPROVER_EMAILS: OWNER,
        QB_ENVIRONMENT: 'sandbox',
        QB_REALM_ID: REALM,
        POSTING_ENABLED: 'true',
        GOOGLE_CLIENT_ID: 'g',
        GOOGLE_CLIENT_SECRET: 'g',
        QB_CLIENT_ID: 'q',
        QB_CLIENT_SECRET: 'q',
        TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
      },
      outboundService: outside,
    }),
  );
});
after(() => mf.dispose());

const jar = new Map();
async function browse(path, { form, ...init } = {}) {
  const headers = { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...init.headers };
  const body = form && new URLSearchParams(form).toString();
  const response = await mf.dispatchFetch(ORIGIN + path, {
    redirect: 'manual',
    ...init,
    ...(form ? { method: 'POST', body } : {}),
    headers: { ...headers, ...(form ? { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
  });
  for (const cookie of response.headers.getSetCookie()) {
    const [name, value] = cookie.split(';')[0].split(/=(.*)/s);
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  return response;
}
const stateOf = (response) => new URL(response.headers.get('Location')).searchParams.get('state');
const csrf = async () => /name="csrf" value="([^"]+)"/.exec(await (await browse('/approvals')).text())[1];

test('propose through Claude, approve in the browser, post once', async () => {
  // The owner signs in and connects QuickBooks.
  const login = await browse('/login');
  assert.equal((await browse(`/login/callback?code=c&state=${stateOf(login)}`)).headers.get('Location'), '/approvals');
  const connect = await browse('/quickbooks/connect', { form: { csrf: await csrf() } });
  const connected = await browse(`/quickbooks/callback?code=c&realmId=${REALM}&state=${stateOf(connect)}`);
  assert.equal(connected.headers.get('Location'), '/approvals?m=connected');

  // Claude connects through OAuth 2.1 with PKCE.
  const redirect = 'https://claude.ai/api/mcp/auth_callback';
  const registered = await browse('/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(registered.status, 201);
  const { client_id } = await registered.json();
  const verifier = 'v'.repeat(64);
  const authorize = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: redirect,
    state: 's',
    scope: 'offline_access',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: `${ORIGIN}/mcp`,
  });
  const consent = await (await browse(`/authorize?${authorize}`)).text();
  assert.match(consent, /cannot post, change or delete/);
  const approved = await browse('/authorize', { form: { handle: /name="handle" value="([^"]+)"/.exec(consent)[1], decision: 'approve' } });
  const finished = await browse(`/callback?code=c&state=${encodeURIComponent(stateOf(approved))}`);
  const code = new URL(finished.headers.get('Location')).searchParams.get('code');
  const token = await browse('/token', {
    form: { grant_type: 'authorization_code', code, redirect_uri: redirect, client_id, code_verifier: verifier, resource: `${ORIGIN}/mcp` },
  });
  const { access_token } = await token.json();
  assert.ok(access_token);

  const callTool = async (name, args, auth = `Bearer ${access_token}`) => {
    const response = await mf.dispatchFetch(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: auth,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    if (response.status !== 200) return { status: response.status };
    const text = await response.text();
    const message = JSON.parse(text.startsWith('{') ? text : /^data: (.+)$/m.exec(text)[1]);
    return JSON.parse(message.result.content[0].text);
  };
  assert.equal((await callTool('get_proposals', {}, 'Bearer wrong')).status, 401);

  // Claude proposes. QuickBooks is untouched.
  const { proposal } = await callTool('propose_expense', {
    date: '2026-12-15',
    bank_account_id: '35',
    lines: [{ account_id: '61', amount: 86.4 }],
  });
  assert.equal(proposal.status, 'pending');
  assert.equal(created.size, 0);

  // The owner approves, and double-clicks.
  const form = { csrf: await csrf(), id: proposal.id, decision: 'approve' };
  const pages = await Promise.all([browse('/approvals/decide', { form }), browse('/approvals/decide', { form })]);
  const texts = await Promise.all(pages.map((p) => p.text()));
  assert.equal(texts.filter((t) => t.includes('Posted to QuickBooks as record 200')).length, 1);
  assert.equal(created.size, 1);
  assert.equal([...created.values()][0].PrivateNote, proposal.id);

  const after = await callTool('get_proposals', {});
  assert.deepEqual([after.proposals[0].status, after.proposals[0].quickbooks_record], ['posted', '200']);
});
