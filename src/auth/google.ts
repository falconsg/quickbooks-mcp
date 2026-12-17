/** "Sign in with Google" with PKCE. Identity only: no access to anyone's Google data is requested. */
import { randomToken, sha256 } from '../crypto';
import type { Env } from '../env';
import { defaultFetcher, limitedJson } from '../http';
import type { GoogleUser } from './allowlist';

export async function googleSignInUrl(
  env: Env,
  options: { redirectUri: string; state: string; verifier: string; domainHint?: string },
): Promise<string> {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: options.state,
    code_challenge: await sha256(options.verifier),
    code_challenge_method: 'S256',
    prompt: 'select_account',
    ...(options.domainHint ? { hd: options.domainHint } : {}), // a hint only; enforced by the allowlist
  }).toString();
  return url.href;
}

export const newVerifier = randomToken;

/** Exchange the code and read who signed in. Google's token is used once and not stored. */
export async function fetchGoogleUser(env: Env, code: string, verifier: string, redirectUri: string): Promise<GoogleUser> {
  const tokenResponse = await defaultFetcher('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokenResponse.ok) throw new Error(`Google token exchange failed (${tokenResponse.status})`);
  const { access_token } = await limitedJson<{ access_token?: string }>(tokenResponse);
  if (!access_token) throw new Error('Google token exchange returned no access token');

  const userResponse = await defaultFetcher('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${access_token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!userResponse.ok) throw new Error(`Google userinfo failed (${userResponse.status})`);
  const user = await limitedJson<Partial<GoogleUser>>(userResponse);
  if (!user.sub || !user.email) throw new Error('Google userinfo had no sub or email');
  return { sub: user.sub, email: user.email, email_verified: user.email_verified === true, name: user.name, hd: user.hd };
}
