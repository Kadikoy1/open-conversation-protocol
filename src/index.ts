import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { authenticate, browserParticipant, Env, issue, oauth, requireAdmin, revoke, revokeBrowserSession } from './auth';
import { beginLogin, browserLogin, clearSession, completeLogin, cookies, sessionCookie } from './browser-login';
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
  if (path === '/mcp' || path.startsWith('/api/') || path.startsWith('/.well-known/') || path.startsWith('/auth/')) {
    const group = path.startsWith('/api/admin/') ? 'admin' : path === '/api/bridge/agentmail' ? 'bridge'
      : path.startsWith('/auth/') ? 'login' : 'participants';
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

// Cookie sessions are accepted only from this origin; bearer credentials are unchanged.
function sameOrigin(c: Context<AppEnv>) {
  const expected = c.env.OCP_PUBLIC_ORIGIN ?? new URL(c.req.url).origin;
  const site = c.req.header('Sec-Fetch-Site');
  if (site && site !== 'same-origin') throw new HttpError(403, 'Cross-site request denied');
  const origin = c.req.header('Origin');
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && origin !== expected) {
    throw new HttpError(403, 'Cross-site request denied');
  }
}

app.get('/auth/config', c => c.json({ browser_login: !!browserLogin(c.env) }));
app.get('/auth/login', c => beginLogin(c.env));
app.get('/auth/callback', c => completeLogin(c.req.raw, c.env));
app.post('/auth/logout', async c => {
  sameOrigin(c);
  const session = cookies(c.req.raw).get(sessionCookie);
  if (session) await revokeBrowserSession(c.env.DB, session);
  return c.body(null, 204, { 'Set-Cookie': clearSession() });
});

app.use('/api/conversations/*', async (c, next) => {
  const session = c.req.header('Authorization') ? undefined : cookies(c.req.raw).get(sessionCookie);
  if (session) sameOrigin(c);
  let participant: string;
  try {
    participant = session ? await browserParticipant(c.env, session) : await authenticate(c.req.raw, c.env);
  } catch (error) {
    if (session && error instanceof HttpError && error.status === 401) c.header('Set-Cookie', clearSession());
    throw error;
  }
  const limited = await throttle(c, c.env.PARTICIPANT_LIMIT, participant);
  if (limited) return limited;
  c.set('participant', participant);
  await next();
});
app.get('/api/conversations', async c => {
  const after = id.optional().parse(c.req.query('after'));
  return c.json(await new Store(c.env.DB, c.get('participant')).list(after));
});
app.post('/api/conversations', async c => {
  const data = await json(c.req.raw, z.object({ title }).strict());
  return c.json(await new Store(c.env.DB, c.get('participant')).create(data.title), 201);
});
app.post('/api/conversations/launch', async c => {
  const data = await json(c.req.raw, z.object({ title, brief: body.optional() }).strict());
  const targets = launchTargets(c.env.OCP_LAUNCH_PARTICIPANTS);
  const store = new Store(c.env.DB, c.get('participant'));
  const conversation = await store.launch(data.title, targets.map(target => target.participant_id), data.brief);
  return c.json({ ...conversation, ...launchLinks(targets, conversation, await store.members(conversation.id)) }, 201);
});
app.get('/api/conversations/:id', async c => {
  return c.json(await new Store(c.env.DB, c.get('participant')).conversation(id.parse(c.req.param('id'))));
});
app.get('/api/conversations/:id/members', async c => {
  return c.json(await new Store(c.env.DB, c.get('participant')).members(id.parse(c.req.param('id'))));
});
app.get('/api/conversations/:id/launch', async c => {
  const store = new Store(c.env.DB, c.get('participant'));
  const conversation = await store.conversation(id.parse(c.req.param('id')));
  if (conversation.role !== 'owner') throw new HttpError(403, 'Owner access required');
  const targets = c.env.OCP_LAUNCH_PARTICIPANTS ? launchTargets(c.env.OCP_LAUNCH_PARTICIPANTS) : [];
  return c.json(launchLinks(targets, conversation, await store.members(conversation.id)));
});
app.get('/api/conversations/:id/messages', async c => {
  const after = z.string().regex(/^\d+$/).transform(Number).pipe(seq).parse(c.req.query('after') ?? '0');
  return c.json(await new Store(c.env.DB, c.get('participant')).history(id.parse(c.req.param('id')), after));
});
app.post('/api/conversations/:id/messages', async c => {
  const data = await json(c.req.raw, z.object({ body }).strict());
  return c.json(await new Store(c.env.DB, c.get('participant')).post(id.parse(c.req.param('id')), data.body), 201);
});
app.put('/api/conversations/:id/members/:participant', async c => {
  const data = await json(c.req.raw, z.object({ role }).strict());
  await new Store(c.env.DB, c.get('participant')).membership(id.parse(c.req.param('id')), id.parse(c.req.param('participant')), data.role);
  return c.body(null, 204);
});
app.delete('/api/conversations/:id/members/:participant', async c => {
  await new Store(c.env.DB, c.get('participant')).membership(id.parse(c.req.param('id')), id.parse(c.req.param('participant')), null);
  return c.body(null, 204);
});
app.post('/api/conversations/:id/cursor', async c => {
  const data = await json(c.req.raw, z.object({ last_seq: seq }).strict());
  await new Store(c.env.DB, c.get('participant')).acknowledge(id.parse(c.req.param('id')), data.last_seq);
  return c.body(null, 204);
});
app.post('/api/conversations/:id/agentmail', async c => {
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
    }
    throw error;
  }
  if (c.req.method !== 'POST') return c.body(null, 405, { Allow: 'POST' });
  const limited = await throttle(c, c.env.PARTICIPANT_LIMIT, participant);
  if (limited) return limited;
  return mcp(c.req.raw, new Store(c.env.DB, participant), config ? challenge : undefined, raw);
});

export default app;
