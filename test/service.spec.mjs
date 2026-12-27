import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Webhook } from 'standardwebhooks';
import { listStagingConversations } from '../scripts/ocp-auth0-pkce.mjs';

const admin = 'e'.repeat(64);
const auth = token => ({ Authorization: 'Bearer ' + token });
const requestFor = (request, token) => (path, method = 'GET', data) =>
  request.fetch(path, { method, data, headers: auth(token) });
const conversations = '/api/conversations';

async function participant(request, kind = 'human') {
  const call = requestFor(request, admin);
  const response = await call('/api/admin/participants', 'POST', { display_name: 'Test ' + kind, kind });
  expect(response.status()).toBe(201);
  const { id } = await response.json();
  if (kind === 'bridge') return { id };
  const credential = await call('/api/admin/participants/' + id + '/credentials', 'POST', {});
  expect(credential.status()).toBe(201);
  const { token } = await credential.json();
  return { id, token, call: requestFor(request, token) };
}

async function room(owner, title = 'Test room') {
  const response = await owner.call(conversations, 'POST', { title });
  expect(response.status()).toBe(201);
  const { id } = await response.json();
  return { id, path: conversations + '/' + id };
}

test('credentials enforce membership, role changes and revocation', async ({ request }) => {
  const owner = await participant(request);
  const other = await participant(request);
  const { path } = await room(owner);
  expect((await request.get(conversations)).status()).toBe(401);
  expect((await requestFor(request, admin)(conversations)).status()).toBe(401);
  expect((await other.call(path + '/messages?participant_id=' + owner.id)).status()).toBe(404);
  expect((await other.call(path + '/messages', 'POST', { body: 'fake', participant_id: owner.id })).status()).toBe(400);
  const member = path + '/members/' + other.id;
  expect((await other.call(member, 'PUT', { role: 'writer' })).status()).toBe(403);
  expect((await owner.call(member, 'PUT', { role: 'reader' })).status()).toBe(204);
  expect((await other.call(path + '/messages')).status()).toBe(200);
  expect((await other.call(path + '/messages', 'POST', { body: 'blocked' })).status()).toBe(403);
  expect((await owner.call(member, 'PUT', { role: 'writer' })).status()).toBe(204);
  const sent = await other.call(path + '/messages', 'POST', { body: 'persisted' });
  expect(sent.status()).toBe(201);
  const { seq } = await sent.json();
  expect((await owner.call(path + '/cursor', 'POST', { last_seq: seq + 100 })).status()).toBe(404);
  expect((await owner.call(path + '/cursor', 'POST', { last_seq: seq })).status()).toBe(204);
  const history = await (await owner.call(path + '/messages')).json();
  expect(history.messages[0]).toMatchObject({ participant_id: other.id, body: 'persisted', seq });
  expect((await (await owner.call(path + '/messages?after=' + seq)).json()).messages).toEqual([]);
  expect((await owner.call(member, 'DELETE')).status()).toBe(204);
  expect((await other.call(path + '/messages')).status()).toBe(404);
  await requestFor(request, admin)('/api/admin/participants/' + other.id + '/credentials', 'DELETE');
  expect((await other.call(conversations)).status()).toBe(401);
});

test('MCP discovery, origin checks and real SDK tool round trip', async ({ request, baseURL }) => {
  const owner = await participant(request, 'llm');
  const unauthenticated = await request.get('/mcp');
  expect(unauthenticated.status()).toBe(401);
  expect(unauthenticated.headers()['www-authenticate']).toContain('oauth-protected-resource/mcp');
  expect(await (await request.get('/.well-known/oauth-protected-resource/mcp')).json()).toMatchObject({
    resource: 'https://ocp.example.com/mcp', authorization_servers: ['https://issuer.example.com'],
  });
  const anonymous = new Client({ name: 'discovery', version: '1.0.0' });
  try {
    await anonymous.connect(new StreamableHTTPClientTransport(new URL('/mcp', baseURL)));
    expect((await anonymous.listTools()).tools.every(tool =>
      tool._meta.securitySchemes[0].scopes.includes('ocp:access'))).toBe(true);
    for (const [name, args] of [
      ['list_conversations', {}],
      ['create_conversation', { title: 'Must not be written' }],
    ]) {
      const result = await anonymous.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(result._meta['mcp/www_authenticate'][0]).toContain('resource_metadata=');
    }
    expect((await (await owner.call(conversations)).json()).conversations).toEqual([]);
  } finally {
    await anonymous.close();
  }
  expect((await request.get('/mcp', { headers: { ...auth(owner.token), Origin: 'https://elsewhere.example' } })).status()).toBe(403);
  const client = new Client({ name: 'ocp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseURL), { requestInit: { headers: auth(owner.token) } });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(['create_conversation', 'list_conversations', 'post_message', 'read_messages']);
    const invoke = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      return JSON.parse(result.content[0].text);
    };
    const { id } = await invoke('create_conversation', { title: 'MCP room' });
    await invoke('post_message', { conversation_id: id, body: 'MCP hello' });
    expect((await invoke('read_messages', { conversation_id: id })).messages[0].body).toBe('MCP hello');
    expect((await invoke('list_conversations', {})).conversations[0].id).toBe(id);
  } finally {
    await client.close();
  }
});

test('signed mail is linked, deduplicated and never reflected', async ({ request }) => {
  const owner = await participant(request);
  const bridge = await participant(request, 'bridge');
  const { path } = await room(owner);
  const member = path + '/members/' + bridge.id;
  const message = { inbox_id: 'inbox@example.test', thread_id: 'thread-1', message_id: 'message-1',
    from: 'Sender <sender@example.test>', reply_to: ['reply@example.test'], text: 'Synthetic mail' };
  expect((await owner.call(member, 'PUT', { role: 'writer' })).status()).toBe(204);
  expect((await owner.call(path + '/agentmail', 'POST', { inbox_id: message.inbox_id,
    thread_id: message.thread_id, participant_id: bridge.id })).status()).toBe(204);
  const signer = new Webhook(Buffer.alloc(32, 7).toString('base64'));
  const deliver = (changes = {}, options = {}) => {
    const raw = JSON.stringify({ event_type: options.type ?? 'message.received', message: { ...message, ...changes } });
    const id = crypto.randomUUID();
    const now = new Date(Date.now() - (options.age ?? 0));
    return request.post('/api/bridge/agentmail', { data: raw, headers: {
      'svix-id': id, 'svix-timestamp': String(Math.floor(now.getTime() / 1000)),
      'svix-signature': options.bad ? 'v1,invalid' : signer.sign(id, now, raw),
    } });
  };
  expect((await deliver({}, { bad: true })).status()).toBe(401);
  expect((await deliver({}, { age: 600000 })).status()).toBe(401);
  const responses = await Promise.all([deliver(), deliver()]);
  expect(responses.map(response => response.status())).toEqual([204, 204]);
  expect((await deliver({ message_id: '2', from: 'Inbox <INBOX@example.test>' })).status()).toBe(204);
  expect((await deliver({ message_id: '3', headers: { 'X-OCP-Loop': '1' } })).status()).toBe(204);
  expect((await deliver({ message_id: '4', thread_id: 'unmapped' })).status()).toBe(204);
  expect((await deliver({ message_id: '5' }, { type: 'message.sent' })).status()).toBe(204);
  expect((await owner.call(member, 'DELETE')).status()).toBe(204);
  expect((await deliver({ message_id: '6' })).status()).toBe(204);
  const { messages } = await (await owner.call(path + '/messages')).json();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    body: 'Synthetic mail', source: 'agentmail', participant_id: bridge.id, display_name: 'Test bridge',
    email_sender_claims: { from: message.from, reply_to: message.reply_to, verified: false },
  });
});

test('human can connect, post literal HTML and reconnect to persisted history', async ({ page, request }) => {
  const owner = await participant(request);
  await page.goto('/');
  await page.getByLabel('Participant token').fill(owner.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByLabel('Conversation title').fill('Browser room');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByLabel('Message', { exact: true }).fill('<img src=x onerror=alert(1)>');
  await page.getByRole('button', { name: 'Post', exact: true }).click();
  await expect(page.getByText('<img src=x onerror=alert(1)>')).toBeVisible();
  await expect(page.locator('img')).toHaveCount(0);
  await page.reload();
  await page.getByLabel('Participant token').fill(owner.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Browser room' })).toBeVisible();
  await expect(page.getByText('<img src=x onerror=alert(1)>')).toBeVisible();
});

test('administration requires the exact configured secret and enrolls each client separately', async ({ request }) => {
  const path = '/api/admin/participants';
  for (const header of [undefined, 'Basic ' + admin, 'Bearer ' + 'f'.repeat(64)]) {
    const response = await request.post(path, {
      data: { display_name: 'Denied', kind: 'human' }, headers: header ? { Authorization: header } : {},
    });
    expect(response.status()).toBe(401);
  }
  const member = await participant(request);
  const another = await participant(request);
  expect((await member.call(path, 'POST', { display_name: 'Denied', kind: 'human' })).status()).toBe(401);
  const enroll = (who, data) => requestFor(request, admin)(path + '/' + who.id + '/oauth', 'PUT', data);
  expect((await enroll(member, { subject: 'same-user' })).status()).toBe(400);
  const first = { subject: 'same-user', client_id: 'chat-client' };
  expect((await enroll(member, first)).status()).toBe(204);
  expect((await enroll(another, first)).status()).toBe(409);
  expect((await enroll(another, { ...first, client_id: 'different-client' })).status()).toBe(204);
  expect((await requestFor(request, admin)(path + '/' + member.id + '/oauth', 'DELETE')).status()).toBe(204);
  expect((await enroll(another, first)).status()).toBe(204);
});

test('ownership, role changes and message writes remain consistent under concurrency', async ({ request }) => {
  const owner = await participant(request);
  const writer = await participant(request);
  const rooms = await Promise.all(Array.from({ length: 4 }, () => room(owner, 'Equal title')));
  expect(new Set(rooms.map(room => room.id)).size).toBe(4);
  const { conversations: owned } = await (await owner.call(conversations)).json();
  expect(owned.map(room => room.role)).toEqual(['owner', 'owner', 'owner', 'owner']);

  const { path } = rooms[0];
  const ownerMember = path + '/members/' + owner.id;
  const member = path + '/members/' + writer.id;
  const attempts = await Promise.all([
    owner.call(ownerMember, 'PUT', { role: 'reader' }),
    owner.call(ownerMember, 'DELETE'),
    ...Array.from({ length: 4 }, () => owner.call(member, 'PUT', { role: 'writer' })),
  ]);
  expect(attempts.map(response => response.status())).toEqual([403, 403, 204, 204, 204, 204]);

  const post = index => writer.call(path + '/messages', 'POST', { body: 'Concurrent ' + index });
  const before = await Promise.all(Array.from({ length: 5 }, (_, index) => post(index + 100)));
  expect(before.every(response => response.status() === 201)).toBe(true);
  const [demote, ...posts] = await Promise.all([
    owner.call(member, 'PUT', { role: 'reader' }),
    ...Array.from({ length: 12 }, (_, index) => post(index)),
  ]);
  expect(demote.status()).toBe(204);
  const accepted = await Promise.all(before.map(response => response.json()));
  for (const response of posts) {
    expect([201, 403]).toContain(response.status());
    if (response.status() === 201) accepted.push(await response.json());
  }
  expect((await post(12)).status()).toBe(403);
  const { messages } = await (await owner.call(path + '/messages')).json();
  expect(messages.map(message => message.seq)).toEqual(accepted.map(message => message.seq).sort((a, b) => a - b));
  expect(new Set(messages.map(message => message.id)).size).toBe(accepted.length);
  expect(messages.every(message => message.participant_id === writer.id)).toBe(true);
  expect((await owner.call(path + '/messages', 'POST', { body: 'Owner still writes' })).status()).toBe(201);
});

test('distinct MCP participants share persistent history with an approved observer', async ({ request, baseURL }) => {
  const first = await participant(request, 'llm');
  const second = await participant(request, 'llm');
  const observer = await participant(request);
  const outsider = await participant(request);
  const clients = [];
  async function connect(token) {
    const client = new Client({ name: 'ocp-demo-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', baseURL), {
      requestInit: { headers: auth(token) },
    }));
    return client;
  }
  async function invoke(client, name, args) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBeFalsy();
    return JSON.parse(result.content[0].text);
  }
  try {
    const author = await connect(first.token);
    const guest = await connect(second.token);
    const { id } = await invoke(author, 'create_conversation', { title: 'OCP staging rehearsal' });
    const path = conversations + '/' + id;
    const { seq } = await invoke(author, 'post_message', { conversation_id: id, body: 'Synthetic A' });
    expect((await guest.callTool({ name: 'read_messages', arguments: { conversation_id: id } })).isError).toBe(true);
    expect((await first.call(path + '/members/' + second.id, 'PUT', { role: 'writer' })).status()).toBe(204);
    expect((await first.call(path + '/members/' + observer.id, 'PUT', { role: 'reader' })).status()).toBe(204);
    expect((await invoke(guest, 'list_conversations', {})).conversations[0].id).toBe(id);
    expect((await invoke(guest, 'read_messages', { conversation_id: id })).messages[0])
      .toMatchObject({ seq, participant_id: first.id, body: 'Synthetic A' });
    await invoke(guest, 'post_message', { conversation_id: id, body: 'Synthetic B' });
    await author.close();
    await guest.close();

    const returningAuthor = await connect(first.token);
    const history = await invoke(returningAuthor, 'read_messages', { conversation_id: id });
    expect(history.messages.map(message => [message.participant_id, message.body])).toEqual([
      [first.id, 'Synthetic A'], [second.id, 'Synthetic B'],
    ]);
    expect(history.messages[1].seq).toBeGreaterThan(seq);
    expect(await (await observer.call(path + '/messages')).json()).toEqual(history);
    expect((await observer.call(path + '/messages', 'POST', { body: 'Denied' })).status()).toBe(403);
    expect((await outsider.call(path + '/messages')).status()).toBe(404);
  } finally {
    await Promise.all(clients.map(client => client.close()));
  }
});

test('atomic OAuth enrolment is safe to retry, including concurrent requests', async ({ request }) => {
  const endpoint = '/api/admin/participants/oauth';
  const payload = {
    display_name: 'OCP Auth0 Test Participant', kind: 'app',
    issuer: 'https://issuer.example.com', client_id: 'native-test', subject: 'auth0|concurrent',
  };
  const enrol = body => requestFor(request, admin)(endpoint, 'POST', body);
  expect((await requestFor(request, 'f'.repeat(64))(endpoint, 'POST', payload)).status()).toBe(401);
  expect((await enrol({ ...payload, issuer: 'https://wrong.example' })).status()).toBe(409);

  const responses = await Promise.all(Array.from({ length: 5 }, () => enrol(payload)));
  expect(responses.map(response => response.status()).sort()).toEqual([200, 200, 200, 200, 201]);
  const results = await Promise.all(responses.map(response => response.json()));
  expect(new Set(results.map(result => result.id)).size).toBe(1);
  expect(results.filter(result => result.status === 'created')).toHaveLength(1);
  expect((await enrol({ ...payload, display_name: 'Different owner' })).status()).toBe(409);
  const retry = await enrol(payload);
  expect(retry.status()).toBe(200);
  expect(await retry.json()).toEqual({ id: results[0].id, status: 'already_enrolled' });
});

test('read-only staging runner verifies anonymous denial and lists with a local credential', async ({ request, baseURL }) => {
  const member = await participant(request, 'app');
  const forwarded = [];
  const fetcher = (input, init) => {
    expect(String(input)).toBe('https://staging.openconversationprotocol.org/mcp');
    expect(init.redirect).toBe('error');
    forwarded.push(new Headers(init.headers).has('Authorization'));
    return fetch(new URL('/mcp', baseURL), init);
  };
  expect(await listStagingConversations(member.token, fetcher)).toEqual({
    unauthenticated: 'rejected', conversationCount: 0, hasMore: false,
  });
  expect(forwarded[0]).toBe(false);
  expect(forwarded).toContain(true);
  await expect(listStagingConversations('invalid-fixture-token', fetcher)).rejects.toThrow();
});

test('MCP 2026 discovery and tool listing work without a legacy handshake', async ({ request }) => {
  const version = '2026-07-28';
  const call = (method, params = {}, token) => request.post('/mcp', {
    headers: {
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version,
      'MCP-Method': method,
      ...(params.name ? { 'MCP-Name': params.name } : {}),
      ...(token ? auth(token) : {}),
    },
    data: { jsonrpc: '2.0', id: 1, method,
      params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } } },
  });

  const rejected = await call('server/discover', {}, 'invalid-fixture-bearer');
  expect(rejected.status()).toBe(401);
  const discovery = await call('server/discover');
  expect(discovery.status()).toBe(200);
  expect(discovery.headers()['mcp-session-id']).toBeUndefined();
  const discovered = (await discovery.json()).result;
  expect(discovered.supportedVersions).toContain(version);
  expect(discovered.capabilities.tools).toBeDefined();

  const listing = await call('tools/list');
  expect(listing.status()).toBe(200);
  const { tools } = (await listing.json()).result;
  expect(tools.map(tool => tool.name).sort()).toEqual(['create_conversation', 'list_conversations', 'post_message', 'read_messages']);
  expect(tools.every(tool => tool._meta.securitySchemes[0].scopes.includes('ocp:access'))).toBe(true);
  const denied = await call('tools/call', { name: 'list_conversations', arguments: {} });
  expect((await denied.json()).result).toMatchObject({ isError: true, _meta: { 'mcp/www_authenticate': expect.any(Array) } });

  const member = await participant(request, 'app');
  const authenticated = await call('tools/call', { name: 'list_conversations', arguments: {} }, member.token);
  expect(authenticated.status()).toBe(200);
  const result = (await authenticated.json()).result;
  expect(JSON.parse(result.content[0].text).conversations).toEqual([]);
});

const launchIds = { muse: '00000000-0000-4000-8000-0000000000a4', chatgpt: '00000000-0000-4000-8000-0000000000a1', codex: '00000000-0000-4000-8000-0000000000a2', claude: '00000000-0000-4000-8000-0000000000a3' };

async function seeded(request, participantId) {
  const credential = await requestFor(request, admin)('/api/admin/participants/' + participantId + '/credentials', 'POST', {});
  expect(credential.status()).toBe(201);
  return { call: requestFor(request, (await credential.json()).token) };
}

test('only humans may launch sessions', async ({ request }) => {
  for (const kind of ['agent', 'app', 'llm']) {
    const caller = await participant(request, kind);
    const response = await caller.call(conversations + '/launch', 'POST', { title: 'Denied' });
    expect(response.status()).toBe(403);
    expect((await (await caller.call(conversations)).json()).conversations).toEqual([]);
  }
});

test('launch creates a session with configured writers and join links', async ({ request }) => {
  const owner = await participant(request);
  expect((await request.post(conversations + '/launch', { data: { title: 'x' } })).status()).toBe(401);
  const response = await owner.call(conversations + '/launch', 'POST', { title: 'Launch room', brief: 'Opening brief' });
  expect(response.status()).toBe(201);
  const launched = await response.json();
  expect(launched.title).toBe('Launch room');
  expect(launched.prompt).toContain(launched.id);
  expect(launched.prompt).not.toContain(launched.title);
  expect(launched.prompt).toContain('Stop and ask');
  expect(launched.targets.find(t => t.participant_id === owner.id).prompt).toBe(launched.prompt);
  for (const [label, id] of Object.entries(launchIds)) {
    const target = launched.targets.find(t => t.participant_id === id);
    expect(target.label.toLowerCase()).toBe(label);
    expect(target.prompt).toContain(launched.id);
    expect(target.prompt).toContain('using next as after');
    expect(target.prompt).not.toContain(launched.title);
    expect(target.prompt).not.toContain(owner.token);
  }
  const path = conversations + '/' + launched.id;
  const history = await (await owner.call(path + '/messages')).json();
  expect(history.messages.map(message => message.body)).toEqual(['Opening brief']);
  const chatgpt = await seeded(request, launchIds.chatgpt);
  expect((await chatgpt.call(path + '/messages', 'POST', { body: 'ChatGPT here' })).status()).toBe(201);
  expect((await chatgpt.call(path + '/launch')).status()).toBe(403);
  const before = await (await owner.call(path + '/members')).json();
  expect(before.find(m => m.id === launchIds.muse).role).toBe('writer');
  const writer = before.find(m => m.id === launchIds.chatgpt);
  expect(writer.last_post).toBeGreaterThan(history.messages[0].seq);
  expect(writer.last_read).toBeNull();
  await chatgpt.call(path + '/cursor', 'POST', { last_seq: history.messages[0].seq });
  const after = await (await owner.call(path + '/members')).json();
  expect(after.find(m => m.id === launchIds.chatgpt).last_read).toBe(history.messages[0].seq);
  const again = await (await owner.call(path + '/launch')).json();
  expect(again).toEqual({ prompt: launched.prompt, targets: launched.targets });
  expect((await owner.call(path + '/members/' + launchIds.chatgpt, 'PUT', { role: 'reader' })).status()).toBe(204);
  expect((await owner.call(path + '/members/' + launchIds.codex, 'DELETE')).status()).toBe(204);
  const filtered = await (await owner.call(path + '/launch')).json();
  expect(filtered.targets.map(target => target.participant_id)).toEqual([launchIds.claude, launchIds.muse, owner.id]);
  const outsider = await participant(request);
  expect((await outsider.call(path + '/launch')).status()).toBe(404);
  expect((await owner.call(conversations + '/launch', 'POST', { title: '' })).status()).toBe(400);
});

async function checkLaunchPrompts(page, session) {
  const bar = page.locator('#launch-links');
  const expected = {
    ChatGPT: 'Use only the "OCP ChatGPT Direct" connector',
    Claude: 'Use only the "OCP Staging" connector',
    Codex: 'Use the direct REST API only',
    Muse: 'existing token-authenticated MCP client',
    'Test human': 'Stop and ask',
  };
  await expect(bar.getByRole('button')).toHaveCount(5);
  await expect(bar.getByRole('link')).toHaveCount(2);
  const copies = new Map();
  for (const [label, hint] of Object.entries(expected)) {
    await bar.getByRole('button', { name: 'Copy prompt for ' + label, exact: true }).click();
    const text = await page.evaluate(() => window.copied);
    expect(text).toContain(hint);
    expect(text).toContain(session.id);
    expect(text).toBe(session.targets.find(t => t.label === label).prompt);
    if (label === 'Codex' || label === 'Muse') expect(text).toContain('saved OCP participant token');
    copies.set(label, text);
  }
  for (const [label, prefix] of [['Claude', 'https://claude.ai/new?q='], ['ChatGPT', 'https://chatgpt.com/?q=']]) {
    const popup = page.waitForEvent('popup');
    await bar.getByRole('link', { name: 'Open in ' + label }).click();
    const tab = await popup;
    expect(tab.url()).toBe(prefix + encodeURIComponent(copies.get(label)));
    await tab.close();
  }
  await page.evaluate(() => { window.denyCopy = true; });
  for (const [label, text] of copies) {
    const dialog = page.waitForEvent('dialog');
    const click = bar.getByRole('button', { name: 'Copy prompt for ' + label, exact: true }).click();
    const prompt = await dialog;
    const value = prompt.defaultValue();
    await prompt.dismiss();
    await click;
    expect(value).toBe(text);
  }
}

test('browser launches, copies each prompt, opens both links and receives live messages', async ({ page, request, context }) => {
  const owner = await participant(request);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text) {
        if (window.denyCopy) throw new Error('Clipboard unavailable');
        window.copied = text;
      },
    } });
  });
  // Intercept both destinations before any navigation leaves the test browser.
  await context.route(/^https:\/\/(chatgpt\.com|claude\.ai)\//, route => route.fulfill({ body: 'Local fixture' }));
  await page.goto('/');
  await page.getByLabel('Participant token').fill(owner.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByLabel('Conversation title').fill('Live room');
  const launchResponse = page.waitForResponse(r => r.url().endsWith('/conversations/launch') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Launch session', exact: true }).click();
  const link = page.getByRole('link', { name: 'Open in ChatGPT' });
  await expect(link).toHaveAttribute('href', /^https:\/\/chatgpt\.com\/\?q=/);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(page.getByRole('link', { name: 'Open in Claude' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy prompt for Codex' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy prompt for Muse' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open in Muse' })).toHaveCount(0);
  await page.getByLabel('Message', { exact: true }).fill('Hello from BC');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByText('Hello from BC')).toBeVisible();
  const live = await (await launchResponse).json();
  const codex = await seeded(request, launchIds.codex);
  expect((await codex.call(conversations + '/' + live.id + '/messages', 'POST', { body: 'Codex reporting in' })).status()).toBe(201);
  await expect(page.getByText('Codex reporting in')).toBeVisible({ timeout: 8000 });
  await expect(page.getByText('Hello from BC')).toHaveCount(1);
  await checkLaunchPrompts(page, live);
  await expect(page.locator('#members')).toContainText(/Codex .*\u00b7 last read in browser unknown \u00b7 last post #\d+/);
});

test('participant credentials work only as bearer tokens and browser OAuth endpoints are absent', async ({ request }) => {
  const owner = await participant(request);
  const cookie = { Cookie: '__Host-ocp_session=' + owner.token };
  expect((await request.get(conversations, { headers: cookie })).status()).toBe(401);
  expect((await request.post(conversations, { headers: cookie, data: { title: 'Cookie room' } })).status()).toBe(401);
  for (const path of ['/auth/config', '/auth/login', '/auth/callback', '/auth/logout']) {
    const response = await request.fetch(path, { method: path.endsWith('logout') ? 'POST' : 'GET', headers: cookie });
    expect(response.status()).toBe(404);
    expect(response.headers()['set-cookie']).toBeUndefined();
  }
  expect((await owner.call(conversations)).status()).toBe(200);
});

test('browser disconnect forgets the token and an administrator can revoke it', async ({ page, request }) => {
  const owner = await participant(request);
  const issued = await requestFor(request, admin)('/api/admin/participants/' + owner.id + '/credentials', 'POST', { hours: 1 });
  expect(issued.status()).toBe(201);
  const { token, expires_at } = await issued.json();
  expect(expires_at - Math.floor(Date.now() / 1000)).toBeGreaterThan(3590);
  expect(expires_at - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(3600);
  await page.goto('/');
  await page.getByLabel('Participant token').fill(token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.getByLabel('Participant token')).toHaveValue('');
  expect((await requestFor(request, token)(conversations)).status()).toBe(200);
  expect((await requestFor(request, admin)('/api/admin/participants/' + owner.id + '/credentials', 'DELETE')).status()).toBe(204);
  await page.getByLabel('Participant token').fill(token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByText('Your participant token is invalid or expired. Connect again.')).toBeVisible();
  await expect(page.getByLabel('Participant token')).toHaveValue('');
});

test('room switching clears old controls and preserves independent drafts during sends', async ({ page, request }) => {
  const owner = await participant(request);
  const first = await room(owner, 'First conversation');
  const second = await room(owner, 'Second conversation');
  let releaseLaunch;
  const launchGate = new Promise(resolve => { releaseLaunch = resolve; });
  let requestedLaunch;
  const launchRequested = new Promise(resolve => { requestedLaunch = resolve; });
  await page.route(first.path + '/launch', async route => {
    requestedLaunch();
    await launchGate;
    await route.fulfill({ json: { prompt: 'First prompt', targets: [
      { participant_id: owner.id, label: 'First participant', open_url: 'https://example.com/' },
    ] } });
  });
  let releaseSend;
  const sendGate = new Promise(resolve => { releaseSend = resolve; });
  let requestedSend;
  const sendRequested = new Promise(resolve => { requestedSend = resolve; });
  await page.route(first.path + '/messages', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    requestedSend();
    await sendGate;
    await route.continue();
  });
  await page.goto('/');
  await page.getByLabel('Participant token').fill(owner.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const firstButton = page.getByRole('button', { name: 'First conversation', exact: true });
  const secondButton = page.getByRole('button', { name: 'Second conversation', exact: true });
  const message = page.getByLabel('Message', { exact: true });
  await firstButton.click();
  await launchRequested;
  await message.fill('First send');
  await message.press('Enter');
  await sendRequested;
  await message.fill('New first draft');
  await secondButton.click();
  await message.fill('Second draft');
  await expect(page.getByRole('button', { name: 'Copy prompt for Test human' })).toBeVisible();
  const launchResponse = page.waitForResponse(first.path + '/launch');
  releaseLaunch();
  await launchResponse;
  await expect(page.getByText('First participant')).toHaveCount(0);
  const sendResponse = page.waitForResponse(response => response.request().method() === 'POST');
  releaseSend();
  await sendResponse;
  await expect(message).toHaveValue('Second draft');
  await firstButton.click();
  await expect(message).toHaveValue('New first draft');
  await expect(page.getByText('First send')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open in First participant' })).toBeVisible();
  await secondButton.click();
  await expect(page.getByText('First participant')).toHaveCount(0);
  await expect(message).toHaveValue('Second draft');
});

test('polling honors Retry-After and returns invalid participant tokens to the connect form', async ({ page, request }) => {
  const owner = await participant(request);
  const example = await room(owner, 'Backoff conversation');
  let reads = 0;
  await page.route(example.path + '/messages?after=0', route => {
    reads++;
    return route.fulfill(reads === 1
      ? { status: 429, headers: { 'Retry-After': '8' }, json: { error: 'Too many requests' } }
      : { status: 401, json: { error: 'Invalid or expired credential' } });
  });
  await page.goto('/');
  await page.clock.install();
  await page.getByLabel('Participant token').fill(owner.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('button', { name: 'Backoff conversation' }).click();
  await expect.poll(() => reads).toBe(1);
  await page.clock.runFor(5000);
  expect(reads).toBe(1);
  await page.clock.runFor(6000);
  await expect(page.getByLabel('Participant token')).toBeVisible();
  await expect(page.getByText('Your participant token is invalid or expired. Connect again.')).toBeVisible();
  expect(reads).toBe(2);
});

test('reading older messages keeps the viewport stable while polling appends new messages', async ({ page, request }) => {
  const owner = await participant(request);
  const response = await owner.call(conversations + '/launch', 'POST', {
    title: 'Staging launch review',
    brief: 'Can we make the staging checklist easy to follow? Let us cover participant-token access, joining a conversation, and reading its history.',
  });
  expect(response.status()).toBe(201);
  const { id } = await response.json();
  const path = conversations + '/' + id + '/messages';
  const codex = await seeded(request, launchIds.codex);
  const chatgpt = await seeded(request, launchIds.chatgpt);
  for (const [speaker, body] of [
    [chatgpt, 'I will check **participant-token access** and confirm that the selected conversation opens again after a refresh.'],
    [codex, 'I will verify that agents continue paging while `more` is true and pass the returned cursor as `after`.'],
    [owner, 'Sounds good. Please capture the desktop and mobile views with the participant controls visible.'],
    [codex, '**Ready for visual review.** The composer stays in view while the conversation scrolls.'],
  ]) expect((await speaker.call(path, 'POST', { body })).status()).toBe(201);
  const output = process.env.OCP_REVIEW_SCREENSHOTS;
  if (output) {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.emulateMedia({ colorScheme: 'light' });
  } else await page.setViewportSize({ width: 390, height: 525 });
  await page.goto('/');
  await page.getByLabel('Participant token').fill(owner.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('button', { name: 'Staging launch review', exact: true }).click();
  await expect(page.getByText('Ready for visual review.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open in ChatGPT' })).toBeVisible();
  if (output) {
    await page.locator('.member-list summary').click();
    await page.screenshot({ path: output + '/ocp-desktop.png' });
    await page.locator('.member-list summary').click();
    await page.getByRole('button', { name: 'Conversations', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: output + '/ocp-mobile.png' });
    await page.setViewportSize({ width: 390, height: 525 });
  }
  const thread = page.locator('#messages');
  await thread.evaluate(list => { list.scrollTop = 0; });
  expect(await thread.evaluate(list => list.scrollHeight - list.clientHeight)).toBeGreaterThan(80);
  expect((await codex.call(path, 'POST', { body: 'A new message arrives while you are reading.' })).status()).toBe(201);
  await expect(thread.locator('li')).toHaveCount(6);
  expect(await thread.evaluate(list => list.scrollTop)).toBe(0);
});

test('sustained requests from a participant receive 429 with retry information', async ({ request }) => {
  const member = await participant(request);
  let limited;
  for (let count = 0; count < 135; count++) {
    const response = await member.call(conversations);
    if (response.status() === 429) {
      limited = response;
      break;
    }
    expect(response.status()).toBe(200);
  }
  expect(limited?.headers()['retry-after']).toBe('60');
});

test('Access browser entry uses its own routes and signs out without a bearer', async ({ page }) => {
  await page.route('**/api/sign-in-options', route => route.fulfill({ json: { access: true } }));
  await page.route('**/api/browser/login', route => route.fulfill({ status: 303, headers: { location: '/?access=1' } }));
  await page.route('**/api/browser/conversations', route => {
    const headers = route.request().headers();
    expect(headers.authorization).toBeUndefined();
    expect(headers['x-ocp-browser']).toBe('1');
    return route.fulfill({ json: { conversations: [], next: null } });
  });
  await page.route('**/cdn-cgi/access/logout', route => route.fulfill({ body: 'Signed out' }));
  await page.goto('/');
  await page.getByRole('link', { name: 'Sign in with Cloudflare Access' }).click();
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible();
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page).toHaveURL(/\/cdn-cgi\/access\/logout$/);
});
