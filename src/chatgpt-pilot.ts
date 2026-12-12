import OAuthProvider, { AuthorizationError, authorizationErrorRedirect, OAuthError, type AuthRequest,
  type OAuthHelpers, type OAuthResourceAuth } from '@cloudflare/workers-oauth-provider';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { accessScope } from './oauth-token';
import { rawBody } from './http';
import { mcp } from './mcp';
import { Store } from './store';

const issuer = 'https://chatgpt-pilot.staging.openconversationprotocol.org';
const resource = issuer + '/mcp';
const clientId = 'https://chatgpt.com/oauth/client.json';
const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
const participant = '6afcd079-cf19-4c07-a378-32b806ebb4ff';
const room = '76ca5160-948c-4d36-8662-ce4639eed58a';
const challenge = 'Bearer resource_metadata="' + issuer + '/.well-known/oauth-protected-resource/mcp", scope="' + accessScope + '"';

type PilotEnv = Pick<Cloudflare.Env, 'DB' | 'PARTICIPANT_LIMIT' | 'REQUEST_LIMIT'> & {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PILOT_ACCESS_ISSUER?: string;
  PILOT_ACCESS_AUDIENCE?: string;
  PILOT_ENROLMENT_ID?: string;
};

function enrolmentSubject(env: PilotEnv, subject: string) {
  return env.PILOT_ENROLMENT_ID + ':' + subject;
}

async function enrolled(env: PilotEnv, subject: string) {
  if (!env.PILOT_ENROLMENT_ID || !subject.startsWith(env.PILOT_ENROLMENT_ID + ':')) return false;
  return !!await env.DB.prepare(
    'SELECT 1 FROM oauth_enrollments WHERE issuer=? AND client_id=? AND subject=? AND participant_id=?',
  ).bind(issuer, clientId, subject, participant).first();
}

function approved(request: AuthRequest) {
  return request.clientId === clientId && request.redirectUri === redirectUri &&
    request.resource === resource && request.codeChallengeMethod === 'S256' &&
    !!request.codeChallenge && !!request.state &&
    request.scope.length === 1 && request.scope[0] === accessScope;
}

async function operator(request: Request, env: PilotEnv) {
  const accessIssuer = env.PILOT_ACCESS_ISSUER;
  const assertion = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!accessIssuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(accessIssuer) ||
      !env.PILOT_ACCESS_AUDIENCE || !assertion) return null;
  try {
    const keys = createRemoteJWKSet(new URL(accessIssuer + '/cdn-cgi/access/certs'), { timeoutDuration: 3000 });
    const { payload } = await jwtVerify(assertion, keys, {
      issuer: accessIssuer, audience: env.PILOT_ACCESS_AUDIENCE, algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub'],
    });
    if (!payload.sub || payload.type !== 'app' || typeof payload.email !== 'string' || !payload.email) return null;
    return enrolmentSubject(env, payload.sub);
  } catch {
    return null;
  }
}

function createPilot() {
  const provider = new OAuthProvider<PilotEnv>({
    apiRoute: '/mcp',
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    resourceMetadata: { resource, authorization_servers: [issuer] },
    requiredScopes: [accessScope],
    scopesSupported: [accessScope],
    clientIdMetadataDocumentEnabled: true,
    clientIdMetadataDocumentFallback: false,
    accessTokenTTL: 600,
    refreshTokenTTL: 3600,
    async tokenExchangeCallback({ clientId: tokenClient, userId, resource: audience, requestedScope, env }) {
      if (tokenClient !== clientId || audience !== resource || requestedScope.length !== 1 ||
          requestedScope[0] !== accessScope || !await enrolled(env, decodeURIComponent(userId))) {
        throw new OAuthError('invalid_grant', { description: 'Pilot enrolment unavailable' });
      }
    },
    defaultHandler: {
      async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname !== '/authorize') return new Response(null, { status: 404 });
        const subject = await operator(request, env);
        if (!subject || !await enrolled(env, subject)) return new Response('Pilot enrolment required', { status: 403 });
        const oauth = env.OAUTH_PROVIDER;
        try {
          if (request.method === 'GET') {
            // Check the fixed client and callback before any lookup of a client-hosted document.
            if (url.searchParams.get('client_id') !== clientId || url.searchParams.get('redirect_uri') !== redirectUri) {
              return new Response('Client or redirect denied', { status: 400 });
            }
            let parsed: AuthRequest;
            try {
              parsed = await oauth.parseAuthRequest(request);
            } catch (error) {
              if (error instanceof AuthorizationError && error.redirectTo) {
                return new Response(null, { status: 302, headers: { Location: error.redirectTo, 'Cache-Control': 'no-store' } });
              }
              throw error;
            }
            if (url.searchParams.get('resource') !== resource || !approved(parsed)) {
              const error = url.searchParams.get('resource') !== resource ? 'invalid_target'
                : parsed.scope.length !== 1 || parsed.scope[0] !== accessScope ? 'invalid_scope' : 'invalid_request';
              return new Response(null, { status: 302, headers: {
                Location: authorizationErrorRedirect(parsed, error, 'Use the pilot resource, ocp:access, state and S256 PKCE'),
                'Cache-Control': 'no-store',
              } });
            }
            const consent = await oauth.beginConsent(parsed);
            consent.headers.set('Content-Type', 'text/html; charset=utf-8');
            const handle = consent.handle.replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
            return new Response('<!doctype html><meta charset="utf-8"><title>OCP ChatGPT pilot</title>' +
              '<h1>Allow ChatGPT to join the Founders’ Room?</h1>' +
              '<p>Grant ocp:access to ChatGPT (chatgpt.com). It can read and post as the existing ChatGPT participant.</p>' +
              '<form method="post" action="/authorize"><input type="hidden" name="handle" value="' + handle + '">' +
              '<button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></form>',
            { headers: consent.headers });
          }
          if (request.method !== 'POST') return new Response(null, { status: 405 });
          if (request.headers.get('Origin') !== issuer ||
              !request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
            return new Response('Invalid consent origin or form', { status: 403 });
          }
          const form = new URLSearchParams(await rawBody(request, 4096));
          const handle = form.get('handle') ?? '';
          if (form.get('decision') !== 'approve') {
            const denial = await oauth.denyConsent(request, handle);
            return new Response(null, { status: 302, headers: denial.headers });
          }
          const consent = await oauth.approveConsent(request, handle, { scope: [accessScope] });
          if (!approved(consent.request)) return new Response('Invalid consent', { status: 400 });
          const grant = await oauth.completeAuthorization({
            request: consent.request, userId: encodeURIComponent(subject), metadata: {}, props: { subject },
            scope: [accessScope], revokeExistingGrants: true,
          });
          consent.headers.set('Location', grant.redirectTo);
          return new Response(null, { status: 302, headers: consent.headers });
        } catch (error) {
          if (error instanceof AuthorizationError) return new Response('Start the authorization again.', { status: 400 });
          throw error;
        }
      },
    },
    apiHandler: {
      async fetch(request, env, ctx) {
        const verified = ctx as ExecutionContext & { auth?: OAuthResourceAuth; props?: { subject?: string } };
        const { auth, props } = verified;
        if (!auth || auth.audience !== resource || auth.clientId !== clientId || !props?.subject ||
            auth.userId !== encodeURIComponent(props.subject) || !await enrolled(env, props.subject)) {
          return new Response('Pilot enrolment unavailable', { status: 403 });
        }
        if (!auth.scope?.includes(accessScope)) {
          return mcp(request, null, challenge, undefined, { room, insufficientScope: true });
        }
        if (!(await env.PARTICIPANT_LIMIT.limit({ key: participant })).success) {
          return new Response('Too many requests', { status: 429, headers: { 'Retry-After': '60' } });
        }
        return mcp(request, new Store(env.DB, participant), challenge, undefined, { room });
      },
    },
  });

  return {
    async fetch(request: Request, env: PilotEnv, ctx: ExecutionContext) {
      const url = new URL(request.url);
      if (url.origin !== issuer || !env.PILOT_ACCESS_ISSUER || !env.PILOT_ACCESS_AUDIENCE || !env.PILOT_ENROLMENT_ID) {
        return new Response(null, { status: 404 });
      }
      const origin = request.headers.get('Origin');
      if (url.pathname === '/mcp' && origin && origin !== issuer) return new Response('Origin denied', { status: 403 });
      if (!(await env.REQUEST_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'local' })).success) {
        return new Response('Too many requests', { status: 429, headers: { 'Retry-After': '60' } });
      }
      if (url.pathname === '/mcp') {
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST', 'WWW-Authenticate': challenge } });
        if (!request.headers.has('Authorization')) return mcp(request, null, challenge, undefined, { room });
      }
      return provider.fetch(request, env, ctx);
    },
  };
}

export default createPilot();
