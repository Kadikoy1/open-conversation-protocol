import { identifyOperator } from './access-identity';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { authenticate, Env, issue, oauth, requireAdmin } from './auth';
import { ingest } from './agentmail';
import { body, external, HttpError, id, json, rawBody, seq, title } from './http';
import { launchLinks, launchTargets } from './launch';
import { mcp } from './mcp';
import { rpcMethod, responseCategory } from './mcp-diagnostics';
import { Store } from './store';
import { accessScope, clientIdLimit } from './oauth-token';

type AppEnv = { Bindings: Env; Variables: { participant: string; rpcMethod?: string; anonymousToolCall?: boolean; authDiagnostic?: string } };
const app = new Hono<AppEnv>();
const expiry = z.number().int().min(1).max(720).default(168);
const role = z.enum(['reader', 'writer']);
const clientId = z.string().min(1).max(clientIdLimit).regex(/^\S+$/);
const kind = z.enum(['human', 'llm', 'agent', 'app', 'bridge']);

app.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
});

const diagnosticsPaths = ['/mcp', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'];

function diagnosticsEnabled(env: Env) {
  return env.OCP_MCP_DIAGNOSTICS === '1' && env.OCP_PUBLIC_ORIGIN === 'https://staging.openconversationprotocol.org';
}

app.use('*', async (c, next) => {
  await next();
  if (!diagnosticsEnabled(c.env) || !diagnosticsPaths.includes(c.req.path)) return;
  const method = c.get('rpcMethod');
  console.log(JSON.stringify({
    event: 'ocp_mcp_diagnostic',
    method: ['GET', 'POST', 'DELETE', 'HEAD', 'OPTIONS'].includes(c.req.method) ? c.req.method : 'OTHER',
    path: c.req.path,
    status: c.res.status,
    rpcMethod: method ?? null,
    category: c.get('authDiagnostic') ?? await responseCategory(c.res, method, c.get('anonymousToolCall')),
  }));
});

async function throttle(c: Context<AppEnv>, binding: RateLimit, key: string) {
  if ((await binding.limit({ key })).success) return null;
  return c.json({ error: 'Too many requests' }, 429, { 'Retry-After': '60' });
}

app.use('*', async (c, next) => {
  const path = c.req.path;
  if (path === '/mcp' || path.startsWith('/api/') || path.startsWith('/.well-known/')) {
    const group = path.startsWith('/api/admin/') ? 'admin' : path === '/api/bridge/agentmail' ? 'bridge' : 'participants';
    const limited = await throttle(c, c.env.REQUEST_LIMIT, group + ':' + (c.req.header('CF-Connecting-IP') ?? 'local'));
    if (limited) return limited;
  }
  await next();
});

app.onError((error, c) => {
  if (error instanceof HttpError) {
    if (error.diagnosticCategory) c.set('authDiagnostic', error.diagnosticCategory);
    return c.json({ error: error.message }, error.status);
  }
  if (error instanceof z.ZodError) {
    return c.json({ error: 'Invalid input', fields: error.issues.map(issue => issue.path.join('.')) }, 400);
  }
  console.error('OCP request failed', c.req.method);
  return c.json({ error: 'Service error' }, 500);
});

app.post('/api/bridge/agentmail', async c => {
  await ingest(c.req.raw, c.env);
  return c.body(null, 204);
});

app.use('/api/admin/*', async (c, next) => {
  await requireAdmin(c.req.raw, c.env);
  await next();
});
app.post('/api/admin/participants', async c => {
  const data = await json(c.req.raw, z.object({ display_name: title, kind }).strict());
  const participant = crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO participants(id,display_name,kind) VALUES (?,?,?)')
    .bind(participant, data.display_name, data.kind).run();
  return c.json({ id: participant }, 201);
});
// Create both records in one transaction, or recover the participant from the existing enrollment.
app.post('/api/admin/participants/oauth', async c => {
  const config = oauth(c.env);
  if (!config) throw new HttpError(503, 'OAuth is disabled');
  const data = await json(c.req.raw, z.object({
    display_name: title,
    kind: z.enum(['human', 'llm', 'agent', 'app']),
    issuer: z.string().url().max(2048),
    client_id: clientId,
    subject: external,
  }).strict());
  if (data.issuer !== config.issuer) throw new HttpError(409, 'OAuth issuer does not match this environment');

  const participant = crypto.randomUUID();
  const identity = [config.issuer, data.client_id, data.subject] as const;
  const [, , enrollment] = await c.env.DB.batch<{ id: string; display_name: string; kind: string }>([
    c.env.DB.prepare(`
      INSERT INTO participants(id,display_name,kind)
      SELECT ?,?,? WHERE NOT EXISTS (
        SELECT 1 FROM oauth_enrollments WHERE issuer=? AND client_id=? AND subject=?
      )
    `).bind(participant, data.display_name, data.kind, ...identity),
    c.env.DB.prepare(`
      INSERT INTO oauth_enrollments(issuer,client_id,subject,participant_id)
      SELECT ?,?,?,id FROM participants WHERE id=?
    `).bind(...identity, participant),
    c.env.DB.prepare(`
      SELECT p.id,p.display_name,p.kind FROM oauth_enrollments e
      JOIN participants p ON p.id=e.participant_id WHERE e.issuer=? AND e.client_id=? AND e.subject=?
    `).bind(...identity),
  ]);
  const enrolled = enrollment.results[0];
  if (!enrolled || enrolled.display_name !== data.display_name || enrolled.kind !== data.kind) {
    throw new HttpError(409, 'OAuth identity is already enrolled for another participant');
  }
  const created = enrolled.id === participant;
  return c.json({ id: enrolled.id, status: created ? 'created' : 'already_enrolled' }, created ? 201 : 200);
});
app.post('/api/admin/participants/:participant/credentials', async c => {
  const participant = id.parse(c.req.param('participant'));
  const { hours } = await json(c.req.raw, z.object({ hours: expiry }).strict());
  const exists = await c.env.DB.prepare("SELECT 1 FROM participants WHERE id=? AND kind<>'bridge'").bind(participant).first();
  if (!exists) throw new HttpError(404, 'Participant unavailable');
  return c.json(await issue(c.env.DB, participant, hours), 201);
});
app.delete('/api/admin/participants/:participant/credentials', async c => {
  await c.env.DB.prepare('DELETE FROM credentials WHERE participant_id=?')
    .bind(id.parse(c.req.param('participant'))).run();
  return c.body(null, 204);
});
app.put('/api/admin/participants/:participant/oauth', async c => {
  const config = oauth(c.env);
  if (!config) throw new HttpError(503, 'OAuth is disabled');
  const participant = id.parse(c.req.param('participant'));
  const { subject, client_id } = await json(c.req.raw, z.object({ subject: external, client_id: clientId }).strict());
  const result = await c.env.DB.prepare(`
    INSERT INTO oauth_enrollments(issuer,client_id,subject,participant_id)
    SELECT ?,?,?,id FROM participants WHERE id=? AND kind<>'bridge'
    ON CONFLICT(issuer,client_id,subject) DO NOTHING
  `).bind(config.issuer, client_id, subject, participant).run();
  if (!result.meta.changes) throw new HttpError(409, 'Participant unavailable or identity already enrolled');
  return c.body(null, 204);
});
app.delete('/api/admin/participants/:participant/oauth', async c => {
  await c.env.DB.prepare('DELETE FROM oauth_enrollments WHERE participant_id=?')
    .bind(id.parse(c.req.param('participant'))).run();
  return c.body(null, 204);
});

app.use('/api/conversations/*', async (c, next) => {
  const participant = await authenticate(c.req.raw, c.env);
  const limited = await throttle(c, c.env.PARTICIPANT_LIMIT, participant);
  if (limited) return limited;
  c.set('participant', participant);
  await next();
});
const browserOrigin = 'https://staging.openconversationprotocol.org';
const browserParticipant = 'de4f6346-2809-4128-9965-0af411bf955e';

app.get('/api/sign-in-options', c => c.json({
  access: !!(c.env.BROWSER_ACCESS_ISSUER && c.env.BROWSER_ACCESS_AUDIENCE &&
    c.env.OCP_PUBLIC_ORIGIN === browserOrigin && new URL(c.req.url).origin === browserOrigin),
}));

// Access protects only this prefix. Its cookie never authenticates the bearer API.
app.use('/api/browser/*', async (c, next) => {
  const env = c.env;
  if (env.OCP_PUBLIC_ORIGIN !== browserOrigin || new URL(c.req.url).origin !== browserOrigin ||
      !env.BROWSER_ACCESS_ISSUER || !env.BROWSER_ACCESS_AUDIENCE) return c.notFound();
  if (c.req.header('Authorization') || (c.req.path !== '/api/browser/login' &&
      (c.req.header('X-OCP-Browser') !== '1' ||
       (c.req.method !== 'GET' && c.req.header('Origin') !== browserOrigin)))) {
    throw new HttpError(403, 'Invalid browser request');
  }
  const subject = await identifyOperator(c.req.raw, {
    PILOT_ACCESS_ISSUER: env.BROWSER_ACCESS_ISSUER, PILOT_ACCESS_AUDIENCE: env.BROWSER_ACCESS_AUDIENCE,
  });
  if (!subject) throw new HttpError(401, 'Sign in again');
  const enrolled = await env.DB.prepare(`
    SELECT 1 FROM oauth_enrollments e JOIN participants p ON p.id=e.participant_id
    WHERE e.issuer=? AND e.client_id=? AND e.subject=? AND p.id=? AND p.kind='human'
  `).bind(env.BROWSER_ACCESS_ISSUER, browserOrigin + '/api/browser', subject, browserParticipant).first();
  if (!enrolled) throw new HttpError(403, 'Browser enrolment required');
  const limited = await throttle(c, env.PARTICIPANT_LIMIT, browserParticipant);
  if (limited) return limited;
  c.set('participant', browserParticipant);
  await next();
});
app.get('/api/browser/login', c => c.redirect('/?access=1', 303));

const conversations = new Hono<AppEnv>();
conversations.get('/conversations', async c => {
  const after = id.optional().parse(c.req.query('after'));
  return c.json(await new Store(c.env.DB, c.get('participant')).list(after));
});
conversations.post('/conversations', async c => {
  const data = await json(c.req.raw, z.object({ title }).strict());
  return c.json(await new Store(c.env.DB, c.get('participant')).create(data.title), 201);
});
conversations.post('/conversations/launch', async c => {
  const participant = c.get('participant');
  const human = await c.env.DB.prepare("SELECT 1 FROM participants WHERE id=? AND kind='human'")
    .bind(participant).first();
  if (!human) throw new HttpError(403, 'Only human participants can launch a session');
  const data = await json(c.req.raw, z.object({ title, brief: body.optional() }).strict());
  const targets = launchTargets(c.env.OCP_LAUNCH_PARTICIPANTS);
  const store = new Store(c.env.DB, participant);
  const conversation = await store.launch(data.title, targets.map(target => target.participant_id), data.brief);
  return c.json({ ...conversation, ...launchLinks(targets, conversation, await store.members(conversation.id), c.env.OCP_PUBLIC_ORIGIN) }, 201);
});
conversations.get('/conversations/:id', async c => {
  return c.json(await new Store(c.env.DB, c.get('participant')).conversation(id.parse(c.req.param('id'))));
});
conversations.get('/conversations/:id/members', async c => {
  return c.json(await new Store(c.env.DB, c.get('participant')).members(id.parse(c.req.param('id'))));
});
conversations.get('/conversations/:id/launch', async c => {
  const store = new Store(c.env.DB, c.get('participant'));
  const conversation = await store.conversation(id.parse(c.req.param('id')));
  if (conversation.role !== 'owner') throw new HttpError(403, 'Owner access required');
  const targets = c.env.OCP_LAUNCH_PARTICIPANTS ? launchTargets(c.env.OCP_LAUNCH_PARTICIPANTS) : [];
  return c.json(launchLinks(targets, conversation, await store.members(conversation.id), c.env.OCP_PUBLIC_ORIGIN));
});
conversations.get('/conversations/:id/messages', async c => {
  const after = z.string().regex(/^\d+$/).transform(Number).pipe(seq).parse(c.req.query('after') ?? '0');
  return c.json(await new Store(c.env.DB, c.get('participant')).history(id.parse(c.req.param('id')), after));
});
conversations.post('/conversations/:id/messages', async c => {
  const data = await json(c.req.raw, z.object({ body }).strict());
  return c.json(await new Store(c.env.DB, c.get('participant')).post(id.parse(c.req.param('id')), data.body), 201);
});
conversations.put('/conversations/:id/members/:participant', async c => {
  const data = await json(c.req.raw, z.object({ role }).strict());
  await new Store(c.env.DB, c.get('participant')).membership(id.parse(c.req.param('id')), id.parse(c.req.param('participant')), data.role);
  return c.body(null, 204);
});
conversations.delete('/conversations/:id/members/:participant', async c => {
  await new Store(c.env.DB, c.get('participant')).membership(id.parse(c.req.param('id')), id.parse(c.req.param('participant')), null);
  return c.body(null, 204);
});
conversations.post('/conversations/:id/cursor', async c => {
  const data = await json(c.req.raw, z.object({ last_seq: seq }).strict());
  await new Store(c.env.DB, c.get('participant')).acknowledge(id.parse(c.req.param('id')), data.last_seq);
  return c.body(null, 204);
});
conversations.post('/conversations/:id/agentmail', async c => {
  const data = await json(c.req.raw, z.object({ inbox_id: external, thread_id: external, participant_id: id }).strict());
  const conversation = id.parse(c.req.param('id'));
  const result = await c.env.DB.prepare(`
    INSERT INTO agentmail_links(inbox_id,thread_id,conversation_id,participant_id)
    SELECT ?,?,m.conversation_id,m.participant_id FROM memberships m
    JOIN participants p ON p.id=m.participant_id
    WHERE m.conversation_id=? AND m.participant_id=? AND m.role='writer' AND p.kind='bridge'
    AND EXISTS (SELECT 1 FROM memberships WHERE conversation_id=m.conversation_id AND participant_id=? AND role='owner')
    ON CONFLICT(inbox_id,thread_id) DO NOTHING
  `).bind(data.inbox_id, data.thread_id, conversation, data.participant_id, c.get('participant')).run();
  if (!result.meta.changes) throw new HttpError(409, 'Link unavailable');
  return c.body(null, 204);
});

app.route('/api', conversations);
app.route('/api/browser', conversations);

function resourceMetadata(c: Context<AppEnv>) {
  const config = oauth(c.env);
  if (!config) return c.notFound();
  return c.json({ resource: config.resource, authorization_servers: [config.issuer],
    scopes_supported: [accessScope], bearer_methods_supported: ['header'] });
}
app.get('/.well-known/oauth-protected-resource/mcp', resourceMetadata);
app.get('/.well-known/oauth-protected-resource', resourceMetadata);
app.all('/mcp', async c => {
  const raw = diagnosticsEnabled(c.env) && c.req.method === 'POST' ? await rawBody(c.req.raw) : undefined;
  if (raw !== undefined) c.set('rpcMethod', rpcMethod(raw));
  const config = oauth(c.env);
  const origin = c.req.header('Origin');
  if (origin && origin !== (c.env.OCP_PUBLIC_ORIGIN ?? new URL(c.req.url).origin)) {
    throw new HttpError(403, 'Origin denied');
  }
  const challenge = config
    ? 'Bearer realm="ocp", resource_metadata="' + config.discovery + '", scope="' + accessScope + '"'
    : 'Bearer realm="ocp"';
  if (config && c.req.method === 'POST' && !c.req.header('Authorization')) {
    if (c.get('rpcMethod') === 'tools/call') c.set('anonymousToolCall', true);
    return mcp(c.req.raw, null, challenge, raw);
  }
  let participant: string;
  try {
    participant = await authenticate(c.req.raw, c.env, true);
  } catch (error) {
    if (error instanceof HttpError && (error.status === 401 || error.message === 'Missing ocp:access scope')) {
      const reason = error.status === 403 ? ', error="insufficient_scope"'
        : c.req.header('Authorization') ? ', error="invalid_token"' : '';
      c.header('WWW-Authenticate', challenge + reason);
      if (config && c.req.method === 'POST' && error.status === 403) {
        const body = raw ?? await rawBody(c.req.raw);
        if (rpcMethod(body) === 'tools/call') {
          c.set('authDiagnostic', 'insufficient_scope');
          return mcp(c.req.raw, null, challenge, body, { insufficientScope: true });
        }
      }
    }
    throw error;
  }
  if (c.req.method !== 'POST') return c.body(null, 405, { Allow: 'POST' });
  const limited = await throttle(c, c.env.PARTICIPANT_LIMIT, participant);
  if (limited) return limited;
  return mcp(c.req.raw, new Store(c.env.DB, participant), config ? challenge : undefined, raw);
});

export default app;
