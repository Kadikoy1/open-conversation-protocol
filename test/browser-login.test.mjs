import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beginLogin, browserLogin, completeLogin } from '../src/browser-login.ts';

const issuer = 'https://issuer.example/';
const origin = 'https://ocp.example';
const resource = origin + '/mcp';
const { privateKey, publicKey } = await generateKeyPair('ES256');
const keys = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
const sign = (options = {}) => new SignJWT({ scope: options.scope ?? 'ocp:access', client_id: options.client ?? 'browser-client' })
  .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt' })
  .setIssuer(issuer).setAudience(options.audience ?? resource).setSubject(options.subject ?? 'auth0|bc')
  .setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime('5m').sign(privateKey);

function database() {
  const issued = [];
  return {
    issued,
    prepare: sql => ({
      bind: (...values) => ({
        run: async () => {
          const enrolled = ['browser-client', 'other-client'].includes(values[3]) && values[4] === 'auth0|bc';
          if (enrolled && sql.includes('INSERT INTO browser_sessions')) issued.push(values);
          return { meta: { changes: Number(enrolled) } };
        },
      }),
    }),
  };
}

const env = (DB = database()) => ({
  DB, OCP_PUBLIC_ORIGIN: origin, OAUTH_ISSUER: issuer, OAUTH_JWKS_URL: issuer + '.well-known/jwks.json',
  OAUTH_AUTHORIZATION_URL: issuer + 'authorize', OAUTH_TOKEN_URL: issuer + 'oauth/token', OCP_BROWSER_CLIENT_ID: 'browser-client',
});

async function start(environment) {
  const response = await beginLogin(environment);
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location'));
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /^__Host-ocp_login=[\w-]+\.[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
  return { location, cookie: cookie.split(';')[0], verifier: cookie.split(';')[0].split('.')[1] };
}

const callback = (state, cookie, extra = '') =>
  new Request(origin + '/auth/callback?code=abc&state=' + state + extra, { headers: { Cookie: cookie } });

test('browser login is disabled unless every setting is a valid HTTPS value', () => {
  assert.ok(browserLogin(env()));
  for (const change of [{ OCP_BROWSER_CLIENT_ID: '' }, { OAUTH_TOKEN_URL: 'http://issuer.example/token' }, { OAUTH_AUTHORIZATION_URL: undefined }]) {
    assert.equal(browserLogin({ ...env(), ...change }), null);
  }
});

test('authorization request uses S256 PKCE, state, the exact audience and the fixed callback', async () => {
  const { location, verifier } = await start(env());
  assert.equal(location.origin + location.pathname, issuer + 'authorize');
  const params = Object.fromEntries(location.searchParams);
  assert.equal(params.client_id, 'browser-client');
  assert.equal(params.redirect_uri, origin + '/auth/callback');
  assert.equal(params.audience, resource);
  assert.equal(params.resource, undefined);
  assert.equal(params.scope, 'ocp:access');
  assert.equal(params.code_challenge_method, 'S256');
  assert.equal(params.code_challenge, createHash('sha256').update(verifier).digest('base64url'));
  assert.ok(params.state.length >= 43);
});

test('callback exchanges the code, verifies the token and issues a Strict session cookie', async () => {
  const DB = database();
  const environment = env(DB);
  const { location, cookie, verifier } = await start(environment);
  let exchanged;
  const fetch = async (url, init) => {
    exchanged = { url, form: Object.fromEntries(new URLSearchParams(init.body.toString())) };
    return Response.json({ access_token: await sign(), token_type: 'Bearer' });
  };
  const response = await completeLogin(callback(location.searchParams.get('state'), cookie), environment, { fetch, keys });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/');
  assert.equal(exchanged.url, issuer + 'oauth/token');
  assert.deepEqual(exchanged.form, { grant_type: 'authorization_code', code: 'abc', redirect_uri: origin + '/auth/callback',
    client_id: 'browser-client', code_verifier: verifier });
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.some(value => value.startsWith('__Host-ocp_login=;')));
  assert.ok(cookies.some(value => /^__Host-ocp_session=ocp_[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/.test(value)));
  assert.deepEqual(DB.issued[0].slice(2), [issuer, 'browser-client', 'auth0|bc']);
});

test('callback refuses bad state, foreign issuer, bad tokens and unenrolled subjects', async () => {
  const environment = env();
  const cases = [
    [s => s + 'x', {}, 'failed'],
    [s => s, { extra: '&iss=' + encodeURIComponent('https://evil.example/') }, 'failed'],
    [s => s, { extra: '&error=access_denied' }, 'failed'],
    [s => s, { token: () => sign({ audience: 'https://other.example/mcp' }) }, 'failed'],
    [s => s, { token: () => sign({ scope: 'other' }) }, 'failed'],
    [s => s, { token: () => sign({ client: 'other-client' }) }, 'failed'],
    [s => s, { status: 400 }, 'failed'],
    [s => s, { token: () => sign({ subject: 'auth0|stranger' }) }, 'not_enrolled'],
  ];
  for (const [state, options, outcome] of cases) {
    const { location, cookie } = await start(environment);
    const fetch = async () => options.status ? new Response('{}', { status: options.status })
      : Response.json({ access_token: await (options.token ?? sign)() });
    const response = await completeLogin(callback(state(location.searchParams.get('state')), cookie, options.extra), environment, { fetch, keys });
    assert.equal(response.headers.get('location'), '/?login=' + outcome);
    assert.ok(!response.headers.getSetCookie().some(value => value.startsWith('__Host-ocp_session=ocp_')));
  }
  const missing = await completeLogin(new Request(origin + '/auth/callback?code=abc&state=x'), environment, { keys });
  assert.equal(missing.headers.get('location'), '/?login=failed');
});

test('resource compatibility mode sends resource on both Auth0 requests', async () => {
  const environment = { ...env(), OCP_BROWSER_RESOURCE_MODE: 'resource' };
  const { location, cookie } = await start(environment);
  assert.equal(location.searchParams.get('resource'), resource);
  assert.equal(location.searchParams.get('audience'), null);
  const fetch = async (_url, init) => {
    assert.equal(init.body.get('resource'), resource);
    assert.equal(init.body.get('audience'), null);
    return Response.json({ access_token: await sign() });
  };
  const response = await completeLogin(callback(location.searchParams.get('state'), cookie), environment, { fetch, keys });
  assert.equal(response.headers.get('location'), '/');
});
