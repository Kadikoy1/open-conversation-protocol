import OAuthProvider, { AuthorizationError, authorizationErrorRedirect, OAuthError, type AuthRequest,
  type OAuthHelpers, type OAuthResourceAuth } from '@cloudflare/workers-oauth-provider';
import { identifyOperator } from './access-identity';
import { accessScope } from './oauth-token';
import { rawBody } from './http';
import { mcp } from './mcp';
import { Store } from './store';

type PilotEnv = Pick<Cloudflare.Env, 'DB' | 'PARTICIPANT_LIMIT' | 'REQUEST_LIMIT'> & {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PILOT_ACCESS_ISSUER?: string;
  PILOT_ACCESS_AUDIENCE?: string;
  PILOT_ENROLMENT_ID?: string;
};

export function createPilot(config: {
  issuer: string; clientId: string; redirectUri: string; participant: string; label: 'Claude' | 'ChatGPT';
}) {
  const { issuer, clientId, redirectUri, participant, label } = config;
  const resource = issuer + '/mcp';
  const idleSeconds = 7 * 86400;
  const maxSeconds = 30 * 86400;
  const now = () => Math.floor(Date.now() / 1000);

  // The provider slides the idle deadline. Consent time must survive every rotation.
  function remaining(signedInAt?: number) {
    const time = now();
    if (!signedInAt || !Number.isSafeInteger(signedInAt) || signedInAt > time) return 0;
    return signedInAt + maxSeconds - time;
  }

  const challenge = 'Bearer resource_metadata="' + issuer + '/.well-known/oauth-protected-resource/mcp", scope="' + accessScope + '"';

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
    refreshTokenTTL: idleSeconds,
    refreshTokenIdleTTL: idleSeconds,
    async tokenExchangeCallback({ clientId: tokenClient, userId, resource: audience, requestedScope, env, props }) {
      const seconds = remaining(props?.signedInAt);
      // KV cannot store grants or tokens with less than a minute left.
      if (seconds < 60) throw new OAuthError('invalid_grant', { description: 'Sign in again' });
      if (tokenClient !== clientId || audience !== resource || requestedScope.length !== 1 ||
          requestedScope[0] !== accessScope || !await enrolled(env, decodeURIComponent(userId))) {
        throw new OAuthError('invalid_grant', { description: 'Pilot enrolment unavailable' });
      }
      return {
        accessTokenTTL: Math.min(600, seconds),
        refreshTokenIdleTTL: Math.min(idleSeconds, seconds),
      };
    },
    defaultHandler: {
      async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname !== '/authorize') return new Response(null, { status: 404 });
        const identity = await identifyOperator(request, env);
        const subject = identity && enrolmentSubject(env, identity);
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
            return new Response('<!doctype html><meta charset="utf-8"><title>OCP ' + label + ' pilot</title>' +
              '<h1>Allow ' + label + ' to access its OCP conversations?</h1>' +
              '<p>Grant ocp:access to ' + label + '. It can read conversations the existing ' + label + ' participant belongs to and post where its role permits.</p>' +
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
            request: consent.request, userId: encodeURIComponent(subject), metadata: {}, props: { subject, signedInAt: now() },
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
        const verified = ctx as ExecutionContext & { auth?: OAuthResourceAuth; props?: { subject?: string; signedInAt?: number } };
        const { auth, props } = verified;
        if (!auth || remaining(props?.signedInAt) <= 0 || auth.audience !== resource || auth.clientId !== clientId || !props?.subject ||
            auth.userId !== encodeURIComponent(props.subject) || !await enrolled(env, props.subject)) {
          return new Response('Pilot enrolment unavailable', { status: 403 });
        }
        if (!auth.scope?.includes(accessScope)) {
          return mcp(request, null, challenge, undefined, { insufficientScope: true, allowCreate: false });
        }
        if (!(await env.PARTICIPANT_LIMIT.limit({ key: participant })).success) {
          return new Response('Too many requests', { status: 429, headers: { 'Retry-After': '60' } });
        }
        return mcp(request, new Store(env.DB, participant), challenge, undefined, { allowCreate: false });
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
        if (!request.headers.has('Authorization')) return mcp(request, null, challenge, undefined, { allowCreate: false });
      }
      return provider.fetch(request, env, ctx);
    },
  };
}
