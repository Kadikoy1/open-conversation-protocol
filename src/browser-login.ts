import { createRemoteJWKSet, type JWTVerifyGetKey } from 'jose';
import { issueBrowserSession, oauth, type Env } from './auth.ts';
import { tokenFailureCategory, accessScope, verifyAccessToken } from './oauth-token.ts';

// Browser sign-in: the Worker runs the authorization-code flow with S256 PKCE against the
// configured issuer, verifies the access token with the same verifier MCP uses, maps the
// enrolled issuer/client/subject to a participant, and issues a short-lived opaque OCP
// credential held in an HttpOnly session cookie. The browser never sees an issuer token.

export const sessionCookie = '__Host-ocp_session';
const loginCookie = '__Host-ocp_login';
export const sessionHours = 12;

const encoder = new TextEncoder();
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

function httpsEndpoint(value: string | undefined) {
  if (!value) return null;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password && !url.hash ? url : null;
}

export function browserLogin(env: Env) {
  const config = oauth(env);
  const mode = env.OCP_BROWSER_RESOURCE_MODE?.trim() || "audience";
  if (mode !== "audience" && mode !== "resource") return null;
  const authorize = httpsEndpoint(env.OAUTH_AUTHORIZATION_URL);
  const token = httpsEndpoint(env.OAUTH_TOKEN_URL);
  const clientId = env.OCP_BROWSER_CLIENT_ID?.trim();
  if (!config || !authorize || !token || !clientId) return null;
  return {
    ...config,
    authorize,
    mode,
    token,
    clientId,
    clientSecret: env.OCP_BROWSER_CLIENT_SECRET || undefined,
    callback: new URL('/auth/callback', config.resource).href,
  };
}

export function cookies(request: Request) {
  const jar = new Map<string, string>();
  for (const part of request.headers.get('cookie')?.split(';') ?? []) {
    const index = part.indexOf('=');
    if (index > 0) jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return jar;
}

const setCookie = (name: string, value: string, maxAge: number, sameSite: 'Lax' | 'Strict') =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}`;
export const clearSession = () => setCookie(sessionCookie, '', 0, 'Strict');

function redirect(location: string, ...cookieHeaders: string[]) {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const value of cookieHeaders) headers.append('Set-Cookie', value);
  return new Response(null, { status: 302, headers });
}

export async function beginLogin(env: Env) {
  const login = browserLogin(env);
  if (!login) return new Response('Browser sign-in is not configured', { status: 503 });
  const state = random();
  const verifier = random();
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
  const url = new URL(login.authorize);
  for (const [key, value] of Object.entries({
    response_type: 'code', client_id: login.clientId, redirect_uri: login.callback, scope: accessScope,
    [login.mode]: login.resource, state, code_challenge: challenge, code_challenge_method: 'S256',
  })) url.searchParams.set(key, value);
  // Lax so the cookie returns on the issuer's top-level redirect back to the callback.
  return redirect(url.href, setCookie(loginCookie, state + '.' + verifier, 600, 'Lax'));
}

function same(a: string, b: string) {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

class LoginFailure extends Error {
  constructor(readonly category: string) { super('Browser sign-in failed'); }
}

type Dependencies = { fetch?: typeof fetch; keys?: JWTVerifyGetKey };

export async function completeLogin(request: Request, env: Env, deps: Dependencies = {}) {
  const login = browserLogin(env);
  if (!login) return new Response('Browser sign-in is not configured', { status: 503 });
  const clearLogin = setCookie(loginCookie, '', 0, 'Lax');
  try {
    const params = new URL(request.url).searchParams;
    const [state, verifier] = cookies(request).get(loginCookie)?.split('.') ?? [];
    const returned = params.getAll('state');
    if (!state || !verifier || returned.length !== 1 || !same(returned[0], state)) throw new LoginFailure('state');
    const issuers = params.getAll('iss');
    if (issuers.length > 1 || (issuers.length === 1 && issuers[0] !== login.issuer)) throw new LoginFailure('issuer');
    const codes = params.getAll('code');
    if (params.has('error') || codes.length !== 1 || !codes[0]) throw new LoginFailure('authorization');

    const form = new URLSearchParams({
      grant_type: 'authorization_code', code: codes[0], redirect_uri: login.callback,
      client_id: login.clientId, code_verifier: verifier,
    });
    if (login.mode === "resource") form.set("resource", login.resource);
    if (login.clientSecret) form.set('client_secret', login.clientSecret);
    const response = await (deps.fetch ?? fetch)(login.token.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    const body = response.ok ? await response.json().catch(() => null) as { access_token?: unknown } | null : null;
    if (typeof body?.access_token !== 'string') throw new LoginFailure('token_exchange');

    let claims;
    try {
      claims = await verifyAccessToken(body.access_token,
        deps.keys ?? createRemoteJWKSet(login.jwks, { timeoutDuration: 3000 }), login.issuer, login.resource);
    } catch (error) {
      throw new LoginFailure(tokenFailureCategory(error));
    }
    if (!claims.inScope) throw new LoginFailure('scope');
    if (claims.clientId !== login.clientId) throw new LoginFailure('client_id');
    const token = await issueBrowserSession(env.DB, login.issuer, login.clientId, claims.subject, sessionHours);
    if (!token) throw new LoginFailure('not_enrolled');

    return redirect('/', clearLogin, setCookie(sessionCookie, token, sessionHours * 3600, 'Strict'));
  } catch (error) {
    const category = error instanceof LoginFailure ? error.category : 'service';
    console.log(JSON.stringify({ event: 'ocp_browser_login_failed', category }));
    return redirect('/?login=' + (category === 'not_enrolled' ? 'not_enrolled' : 'failed'), clearLogin);
  }
}
