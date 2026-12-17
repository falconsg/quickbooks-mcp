import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_REALM } from '../demo/fake-quickbooks';
import { type DemoEnvironment, demoEnvironment } from '../demo/environment';
import { seal, unseal } from '../src/crypto';
import { connectCompany, disconnectCompany, getAccessToken } from '../src/quickbooks/connection';

const HOUR = 3_600_000;

describe('QuickBooks connection', () => {
  let demo: DemoEnvironment;
  beforeEach(async () => {
    vi.useRealTimers();
    demo = await demoEnvironment();
  });
  const token = () => getAccessToken(demo.env, demo.vault, demo.books.fetch);

  it('stores tokens encrypted', async () => {
    const { data } = await demo.vault.connection();
    expect(data).toMatch(/^v1\./);
    expect(data).not.toContain('demo-');
  });

  it('reuses a valid token and refreshes an old one', async () => {
    expect(await token()).toBe('demo-access-1');
    vi.useFakeTimers({ now: Date.now() + HOUR, toFake: ['Date'] });
    expect(await token()).toBe('demo-access-2');
    expect(await token()).toBe('demo-access-2');
    expect(demo.books.tokenRefreshes).toBe(2);
  });

  it('refreshes once when many requests arrive together', async () => {
    vi.useFakeTimers({ now: Date.now() + HOUR, toFake: ['Date'] });
    const tokens = await Promise.all(Array.from({ length: 8 }, token));
    expect(new Set(tokens)).toEqual(new Set(['demo-access-2']));
    expect(demo.books.tokenRefreshes).toBe(2);
  });

  it('asks for a new connection after a refresh fails, instead of retrying', async () => {
    vi.useFakeTimers({ now: Date.now() + HOUR, toFake: ['Date'] });
    const broken = vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(getAccessToken(demo.env, demo.vault, broken)).rejects.toThrow(/invalid_grant/);
    expect((await demo.vault.connection()).status).toBe('needs_reconnect');
    await expect(token()).rejects.toThrow(/not connected/);
    expect(broken).toHaveBeenCalledTimes(1);
  });

  it('only accepts the configured company', async () => {
    await disconnectCompany(demo.env, demo.vault, demo.books.fetch);
    const connect = (realmId: string) =>
      connectCompany(demo.env, demo.vault, { code: 'c', realmId, redirectUri: 'https://x.example/quickbooks/callback' }, demo.books.fetch);
    await expect(connect('999')).rejects.toThrow(/not the QuickBooks company/);
    await connect(DEMO_REALM);
    expect((await demo.vault.connection()).status).toBe('connected');
  });

  it('does not use tokens of another company or environment', async () => {
    await expect(getAccessToken({ ...demo.env, QB_REALM_ID: '42' }, demo.vault, demo.books.fetch)).rejects.toThrow(/not connected/);
    await expect(getAccessToken({ ...demo.env, QB_ENVIRONMENT: 'production' }, demo.vault, demo.books.fetch)).rejects.toThrow(/not connected/);
  });

  it('forgets the tokens even if Intuit cannot be reached', async () => {
    const offline = async () => {
      throw new Error('offline');
    };
    expect(await disconnectCompany(demo.env, demo.vault, offline)).toBe(false);
    expect(await demo.vault.connection()).toMatchObject({ data: null, status: 'disconnected' });
  });

  it('opens a sealed value only for the purpose it was made for', async () => {
    const sealed = await seal({ a: 1 }, demo.env.TOKEN_ENCRYPTION_KEY, 'one');
    expect(await unseal(sealed, demo.env.TOKEN_ENCRYPTION_KEY, 'one')).toEqual({ a: 1 });
    await expect(unseal(sealed, demo.env.TOKEN_ENCRYPTION_KEY, 'two')).rejects.toThrow();
  });
});
