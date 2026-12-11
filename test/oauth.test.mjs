import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { tokenFailureCategory, verifyAccessToken } from '../src/oauth-token.ts';
import { authenticate, oauth } from '../src/auth.ts';

const issuer = 'https://issuer.example';
const origin = 'https://ocp.example';
const resource = origin + '/mcp';
const { privateKey, publicKey } = await generateKeyPair('ES256');
const jwks = { keys: [await exportJWK(publicKey)] };
const key = createLocalJWKSet(jwks);
const config = {
  OCP_PUBLIC_ORIGIN: origin, OAUTH_ISSUER: issuer, OAUTH_JWKS_URL: issuer + '/jwks',
};
const sign = (options = {}) => {
  const claims = { scope: options.scope ?? 'ocp:access' };
  if (!options.omitClient) claims.client_id = options.clientId ?? 'connector';
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', typ: options.type ?? 'at+jwt' })
    .setIssuer(options.issuer ?? issuer)
    .setAudience(options.audience ?? resource)
    .setSubject(options.subject ?? 'participant-1')
    .setJti(crypto.randomUUID())
    .setIssuedAt(options.iat ?? Math.floor(Date.now() / 1000))
    .setExpirationTime(options.exp ?? '5m')
    .sign(options.key ?? privateKey);
};

test('OAuth verifies signature, type, lifetime, issuer, exclusive resource audience and client claim', async () => {
  const verify = token => verifyAccessToken(token, key, issuer, resource);
  assert.deepEqual(await verify(await sign()), { subject: 'participant-1', clientId: 'connector', inScope: true });
  assert.equal((await verify(await sign({ scope: 'ocp:access-other' }))).inScope, false);
  for (const options of [
    { audience: 'https://another.example/mcp' }, { audience: [resource, 'https://another.example/mcp'] },
    { issuer: 'https://another-issuer.example' }, { exp: 1 }, { exp: '2h' },
    { iat: Math.floor(Date.now() / 1000) + 100 }, { type: 'JWT' }, { omitClient: true },
    { clientId: ['connector'] }, { key: (await generateKeyPair('ES256')).privateKey },
  ]) {
    await assert.rejects(verify(await sign(options)));
  }
});

test('OAuth grants access only for the exact issuer, client and subject enrollment', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(String(url), config.OAUTH_JWKS_URL);
    return Response.json(jwks);
  });
  let enrolled = true;
  const DB = {
    prepare: () => ({
      bind: (...keys) => ({
        first: async () => enrolled && keys.join('|') === issuer + '|connector|participant-1' ? 'principal' : null,
      }),
    }),
  };
  const using = token => new Request(resource, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(await authenticate(using(await sign()), { ...config, DB }, true), 'principal');
  for (const options of [{ clientId: 'another-client' }, { subject: 'other' }, { scope: 'other' }]) {
    await assert.rejects(authenticate(using(await sign(options)), { ...config, DB }, true), { status: 403 });
  }
  enrolled = false;
  await assert.rejects(authenticate(using(await sign()), { ...config, DB }, true), { status: 403 });
  await assert.rejects(authenticate(using(await sign()), { ...config, DB }), { status: 401 });
});

test('OAuth discovery disables incomplete or unsafe URL configurations', () => {
  assert.equal(oauth(config).resource, resource);
  for (const delta of [
    { OCP_PUBLIC_ORIGIN: origin + '/' }, { OCP_PUBLIC_ORIGIN: 'not a url' }, { OAUTH_ISSUER: 'http://issuer.example' },
    { OAUTH_JWKS_URL: 'https://user@issuer.example/jwks' }, { OAUTH_JWKS_URL: undefined },
  ]) assert.equal(oauth({ ...config, ...delta }), null);
});

test('Auth0 RFC 9068 RS256 access token meets the staging contract', async () => {
  const issuer = 'https://dev-c5r8hkva3vnw4dm6.us.auth0.com/';
  const resource = 'https://staging.openconversationprotocol.org/mcp';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'auth0-fixture' }] });
  const clientId = 'test-auth0-client';
  const subject = 'auth0|test-user';
  const signFixture = ({ claims = { client_id: clientId, scope: 'ocp:access' },
    type = 'at+jwt', aud = resource, iss = issuer } = {}) => new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', typ: type, kid: 'auth0-fixture' })
    .setIssuer(iss)
    .setAudience(aud)
    .setSubject(subject)
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
  const verify = async overrides => verifyAccessToken(await signFixture(overrides), key, issuer, resource);
  assert.deepEqual(await verify(), { clientId, subject, inScope: true });
  await assert.rejects(verify({ type: 'JWT', claims: { azp: clientId, scope: 'ocp:access' } }));
  await assert.rejects(verify({ iss: issuer.slice(0, -1) }));
  await assert.rejects(verify({ aud: [resource, issuer + 'userinfo'] }));
  assert.equal((await verify({ claims: { client_id: clientId, permissions: ['ocp:access'] } })).inScope, false);
});

test('JWT diagnostics expose a fixed category rather than a claim value', async () => {
  for (const [options, expected] of [
    [{ issuer: 'https://fixture-secret.example' }, 'jwt_issuer'],
    [{ audience: [resource, 'https://fixture-secret.example'] }, 'jwt_audience'],
    [{ audience: 'https://fixture-secret.example' }, 'jwt_audience'],
    [{ omitClient: true }, 'jwt_client_id'],
    [{ type: 'JWT' }, 'jwt_type'],
    [{ exp: 1 }, 'jwt_expired'],
  ]) {
    const token = await sign(options);
    await assert.rejects(verifyAccessToken(token, key, issuer, resource), error => tokenFailureCategory(error) === expected);
  }
});

test('only the approved staging MCP client accepts the exact resource and UserInfo audience pair', async t => {
  const stagingIssuer = 'https://dev-c5r8hkva3vnw4dm6.us.auth0.com/';
  const stagingOrigin = 'https://staging.openconversationprotocol.org';
  const stagingResource = stagingOrigin + '/mcp';
  const userInfo = stagingIssuer + 'userinfo';
  const clientId = '9u3kYuT4aFKPHSOt9XpTt5uXgdol0g4H';
  const token = options => sign({ issuer: stagingIssuer, audience: [stagingResource, userInfo], clientId, ...options });
  let enrolled = true;
  let lookups = 0;
  const DB = {
    prepare: () => ({
      bind: (...values) => ({
        first: async () => {
          lookups++;
          return enrolled && values.join('|') === stagingIssuer + '|' + clientId + '|participant-1' ? 'staging-chatgpt' : null;
        },
      }),
    }),
  };
  const settings = {
    DB, OCP_PUBLIC_ORIGIN: stagingOrigin, OAUTH_ISSUER: stagingIssuer,
    OAUTH_JWKS_URL: stagingIssuer + '.well-known/jwks.json', OCP_STAGING_CHATGPT_USERINFO: '1',
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json(jwks));
  const request = (jwt, url = stagingResource) => new Request(url, { headers: { Authorization: 'Bearer ' + jwt } });
  const authenticateMcp = async (options, env = settings, url) => authenticate(request(await token(options), url), env, true);
  assert.equal(await authenticateMcp(), 'staging-chatgpt');
  assert.equal(await authenticateMcp({ audience: [userInfo, stagingResource] }), 'staging-chatgpt');
  assert.equal(await authenticateMcp({ audience: stagingResource }, { ...settings, OCP_STAGING_CHATGPT_USERINFO: '0' }), 'staging-chatgpt');

  const before = lookups;
  for (const options of [
    { clientId: 'other-client' },
    { omitClient: true },
    { issuer: stagingIssuer.slice(0, -1) },
    { audience: userInfo },
    { audience: [stagingResource, stagingResource] },
    { audience: [stagingResource, userInfo + '/'] },
    { audience: [stagingResource, userInfo, stagingResource] },
    { type: 'JWT' },
    { exp: 1 },
    { key: (await generateKeyPair('ES256')).privateKey },
  ]) await assert.rejects(authenticateMcp(options), { status: 401 });
  await assert.rejects(authenticateMcp({}, { ...settings, OCP_STAGING_CHATGPT_USERINFO: undefined }), { status: 401 });
  await assert.rejects(authenticateMcp({}, settings, stagingOrigin + '/auth/callback'), { status: 401 });
  await assert.rejects(authenticateMcp({}, settings, 'https://other.example/mcp'), { status: 401 });
  const otherResource = 'https://other.example/mcp';
  await assert.rejects(authenticateMcp({ audience: [otherResource, userInfo] },
    { ...settings, OCP_PUBLIC_ORIGIN: 'https://other.example' }, otherResource), { status: 401 });
  const otherIssuer = 'https://other-issuer.example/';
  await assert.rejects(authenticateMcp({ issuer: otherIssuer, audience: [stagingResource, otherIssuer + 'userinfo'] },
    { ...settings, OAUTH_ISSUER: otherIssuer }), { status: 401 });
  await assert.rejects(authenticate(request(await token()), settings), { status: 401 });
  await assert.rejects(verifyAccessToken(await token(), key, stagingIssuer, stagingResource),
    error => tokenFailureCategory(error) === 'jwt_audience');
  assert.equal(lookups, before);

  await assert.rejects(authenticateMcp({ scope: 'wrong-scope' }), { status: 403 });
  await assert.rejects(authenticateMcp({ subject: 'other-subject' }), { status: 403 });
  enrolled = false;
  await assert.rejects(authenticateMcp(), { status: 403 });
});
