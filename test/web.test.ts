/** The approvals page, as a browser would use it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_PERSON, type DemoEnvironment, demoEnvironment } from '../demo/environment';
import { DEMO_REALM } from '../demo/fake-quickbooks';
import type { Env } from '../src/env';
import { expenseFrom } from '../src/proposals/transaction';
import { webHandler } from '../src/web/router';

const ORIGIN = 'https://books.example.com';
const ctx = {} as ExecutionContext;
let demo: DemoEnvironment;
let googleUser: Record<string, unknown>;

beforeEach(async () => {
  demo = await demoEnvironment();
  googleUser = { sub: '1', email: DEMO_PERSON, email_verified: true };
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (input === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'google' });
    if (input === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json(googleUser);
    return demo.books.fetch(input, init);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A browser with a cookie jar. */
class Browser {
  private readonly cookies = new Map<string, string>();

  async request(path: string, init: RequestInit = {}, env: Env = demo.env): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    const response = await webHandler.fetch(new Request(ORIGIN + path, { ...init, headers }), env as never, ctx);
    for (const cookie of response.headers.getSetCookie()) {
      expect(cookie).toMatch(/^__Host-.+; Path=\/; .*Secure; HttpOnly; SameSite=Lax$/);
      const [name, value] = cookie.split(';')[0].split(/=(.*)/s);
      if (value) this.cookies.set(name, value);
      else this.cookies.delete(name);
    }
    return response;
  }

  async signIn(): Promise<Response> {
    const start = await this.request('/login');
    const google = new URL(start.headers.get('Location')!);
    expect(google.origin).toBe('https://accounts.google.com');
    return this.request(`/login/callback?code=c&state=${google.searchParams.get('state')}`);
  }

  async page(): Promise<string> {
    return (await this.request('/approvals')).text();
  }

  async post(path: string, fields: Record<string, string>, origin = ORIGIN): Promise<Response> {
    const csrf = /name="csrf" value="([^"]+)"/.exec(await this.page())?.[1] ?? '';
    return this.request(path, { method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ csrf, ...fields }) });
  }
}

const propose = async (memo = 'Van 2') =>
  (
    await demo.services.proposals.propose(
      expenseFrom({ date: '2026-12-15', bank_account_id: '35', vendor_id: '12', memo, lines: [{ account_id: '61', amount: 86.4 }] }),
      DEMO_PERSON,
    )
  ).proposal.id;

describe('unfinished setup', () => {
  it('names the settings that are missing or not a value, without showing them', async () => {
    const env = { ...demo.env, TOKEN_ENCRYPTION_KEY: undefined as never, QB_CLIENT_ID: 'npx wrangler secret put QB_CLIENT_ID' };
    const response = await new Browser().request('/login', {}, env);
    expect(response.status).toBe(503);
    const html = await response.text();
    expect(html).toContain('QB_CLIENT_ID, TOKEN_ENCRYPTION_KEY');
    expect(html).not.toContain('wrangler');
  });
});

describe('signing in', () => {
  it('sends strangers to sign in', async () => {
    for (const path of ['/approvals', '/quickbooks/callback?code=x']) {
      expect((await new Browser().request(path)).headers.get('Location')).toBe('/login');
    }
  });

  it('accepts an approver', async () => {
    const browser = new Browser();
    expect((await browser.signIn()).headers.get('Location')).toBe('/approvals');
    expect(await browser.page()).toContain(`signed in as ${DEMO_PERSON}`);
  });

  it('refuses people who may use Claude but not approve, and unverified emails', async () => {
    demo.env.ALLOWED_EMAILS = 'staff@example.com';
    googleUser = { sub: '2', email: 'staff@example.com', email_verified: true };
    expect((await new Browser().signIn()).status).toBe(403);
    googleUser = { sub: '1', email: DEMO_PERSON, email_verified: false };
    expect((await new Browser().signIn()).status).toBe(403);
  });

  it('refuses a callback this browser did not start', async () => {
    const start = await new Browser().request('/login');
    const state = new URL(start.headers.get('Location')!).searchParams.get('state');
    expect((await new Browser().request(`/login/callback?code=c&state=${state}`)).status).toBe(400);
  });

  it('locks out an approver as soon as they are removed', async () => {
    const browser = new Browser();
    await browser.signIn();
    const response = await browser.request('/approvals', {}, { ...demo.env, APPROVER_EMAILS: 'new@example.com' });
    expect(response.headers.get('Location')).toBe('/login');
  });

  it('ends the session on sign out', async () => {
    const browser = new Browser();
    await browser.signIn();
    await browser.post('/logout', {});
    expect((await browser.request('/approvals')).headers.get('Location')).toBe('/login');
  });
});

describe('deciding', () => {
  let browser: Browser;
  beforeEach(async () => {
    browser = new Browser();
    await browser.signIn();
  });

  it('approves and posts', async () => {
    const id = await propose();
    expect(await browser.page()).toContain('Corner Fuel Example');
    const response = await browser.post('/approvals/decide', { id, decision: 'approve' });
    expect(await response.text()).toContain('Posted to QuickBooks as record 200');
    expect(demo.books.creates).toHaveLength(1);
  });

  it('rejects without posting', async () => {
    const id = await propose();
    expect((await browser.post('/approvals/decide', { id, decision: 'reject' })).headers.get('Location')).toBe('/approvals?m=rejected');
    expect(demo.books.creates).toHaveLength(0);
  });

  it('ignores forms from other sites, without the token, or by GET', async () => {
    const id = await propose();
    const decision = { id, decision: 'approve' };
    expect((await browser.post('/approvals/decide', decision, 'https://evil.example')).status).toBe(403);
    expect((await browser.post('/approvals/decide', { ...decision, csrf: 'wrong' })).status).toBe(403);
    await browser.request(`/approvals/decide?id=${id}&decision=approve`);
    expect(demo.books.creates).toHaveLength(0);
  });

  it('shows text from Claude as text', async () => {
    await propose('<img src=x onerror=alert(1)>');
    const html = await browser.page();
    expect(html).not.toContain('<img');
    expect(html).toContain('&#60;img');
  });

  it('cannot be framed and runs no scripts', async () => {
    const { headers } = await browser.request('/approvals');
    expect(headers.get('Content-Security-Policy')).toMatch(/default-src 'none'.*frame-ancestors 'none'/);
    expect(headers.get('Cache-Control')).toBe('no-store');
  });

  it('asks a person to settle an unclear posting', async () => {
    const id = await propose();
    demo.books.nextCreate = 'saved_but_no_answer';
    const html = await (await browser.post('/approvals/decide', { id, decision: 'approve' })).text();
    expect(html).toContain('This may or may not be in QuickBooks');
    await browser.post('/approvals/resolve', { id, decision: 'found' });
    expect((await demo.services.proposals.list())[0].status).toBe('posted');
  });

  it('disconnects and reconnects QuickBooks', async () => {
    expect((await browser.post('/quickbooks/disconnect', {})).headers.get('Location')).toBe('/approvals?m=disconnected');
    const start = await browser.post('/quickbooks/connect', {});
    const intuit = new URL(start.headers.get('Location')!);
    expect(intuit.origin).toBe('https://appcenter.intuit.com');
    expect(intuit.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/quickbooks/callback`);
    const state = intuit.searchParams.get('state');
    const wrong = await browser.request(`/quickbooks/callback?code=c&realmId=${DEMO_REALM}&state=wrong`);
    expect(wrong.headers.get('Location')).toBe('/approvals?m=connect_failed');

    const again = new URL((await browser.post('/quickbooks/connect', {})).headers.get('Location')!).searchParams.get('state');
    expect(again).not.toBe(state);
    const done = await browser.request(`/quickbooks/callback?code=c&realmId=${DEMO_REALM}&state=${again}`);
    expect(done.headers.get('Location')).toBe('/approvals?m=connected');
    expect((await demo.vault.connection()).status).toBe('connected');
  });
});
