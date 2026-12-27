import test from 'node:test';
import { Store } from '../src/store.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const scenarios = ['membership and revocation', 'seven-day idle expiry', '30-day hard limit'];
for (const pilot of ['chatgpt', 'claude']) {
  for (const scenario of scenarios) connectorTest(pilot, scenario);
}

function connectorTest(pilot, scenario) {
const claude = pilot === 'claude';
test(pilot + ' pilot with PKCE and ' + scenario, async () => {
  const out = await mkdtemp(join(tmpdir(), 'ocp-pilot-'));
  let mf;
  try {
    execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy',
      '--config', claude ? 'wrangler.claude-pilot.example.jsonc' : 'wrangler.chatgpt-pilot.jsonc', '--dry-run', '--outdir', out], { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
    const origin = 'https://' + pilot + '-pilot.staging.openconversationprotocol.org';
    const accessIssuer = 'https://test-team.cloudflareaccess.com';
    const aud = 'pilot-access-audience';
    const subject = 'test-operator';
    const enrolment = 'pilot-fixture';
    const client = claude ? 'https://claude.ai/oauth/mcp-oauth-client-metadata' : 'https://chatgpt.com/oauth/client.json';
    const callback = claude ? 'https://claude.ai/api/mcp/auth_callback' : 'https://chatgpt.com/connector_platform_oauth_redirect';
    const participant = claude ? 'a6d801ce-8c94-4a30-97a7-e30e017de6e5' : '6afcd079-cf19-4c07-a378-32b806ebb4ff';
    const room = '76ca5160-948c-4d36-8662-ce4639eed58a';
    const owner = '00000000-0000-4000-8000-000000000001';
    const resource = origin + '/mcp';
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const sign = audience => new SignJWT({ type: 'app', email: 'operator@example.com' })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(accessIssuer).setAudience(audience)
      .setSubject(subject).setIssuedAt().setExpirationTime('5m').sign(privateKey);
    const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
    mf = new Miniflare(convertV4MiniflareOptions({
      // Use a test-only Worker entry point. No clock override ships in either pilot.
      modules: [{ type: 'ESModule', path: 'clock.js', contents: `
        import worker from './${pilot}-pilot.js';
        const realNow = Date.now;
        export default { fetch(request, env, ctx) {
          const offset = Number(request.headers.get('X-Test-Seconds') || 0);
          Date.now = () => realNow() + offset * 1000;
          return worker.fetch(request, env, ctx);
        } };
      ` }, { type: 'ESModule', path: pilot + '-pilot.js', contents: await readFile(join(out, pilot + '-pilot.js'), 'utf8') }],
      compatibilityDate: '2026-08-06', compatibilityFlags: ['global_fetch_strictly_public'],
      kvNamespaces: ['OAUTH_KV'], d1Databases: ['DB'],
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1201', simple: { limit: 120, period: 60 } },
        PARTICIPANT_LIMIT: { namespace_id: '1202', simple: { limit: 60, period: 60 } } },
      bindings: { PILOT_ACCESS_ISSUER: accessIssuer, PILOT_ACCESS_AUDIENCE: aud, PILOT_ENROLMENT_ID: enrolment },
      outboundService(request) {
        if (request.url === client) return Response.json({ client_id: client, client_name: pilot,
          redirect_uris: [callback], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'] });
        if (request.url === accessIssuer + '/cdn-cgi/access/certs') return Response.json({ keys: [jwk] });
        return new Response(null, { status: 404 });
      },
    }));
    const db = await mf.getD1Database('DB');
    for (const name of ['0001_init.sql', '0002_identity_and_mail.sql', '0003_auth_and_sender.sql']) {
      const sql = (await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'))
        .replace(/^--[^\n]*/gm, '').split(';').map(x => x.trim()).filter(Boolean);
      await db.batch(sql.map(statement => db.prepare(statement)));
    }
    await db.batch([
      db.prepare("INSERT INTO participants(id, display_name, kind) VALUES (?, ?, 'app')").bind(participant, pilot),
      db.prepare("INSERT INTO participants VALUES (?, 'Owner', 'human')").bind(owner),
      db.prepare("INSERT INTO conversations(id, title) VALUES (?, 'Founders Room')").bind(room),
      db.prepare("INSERT INTO memberships VALUES (?, ?, 'writer')").bind(room, participant),
      db.prepare('INSERT INTO oauth_enrollments(issuer,client_id,subject,participant_id) VALUES (?, ?, ?, ?)')
        .bind(origin, client, enrolment + ':' + subject, participant),
    ]);
    const req = (path, init) => mf.dispatchFetch(origin + path, init);
    const meta = await (await req('/.well-known/oauth-protected-resource/mcp')).json();
    assert.equal(meta.resource, resource);
    assert.deepEqual(meta.scopes_supported, ['ocp:access']);
    const server = await (await req('/.well-known/oauth-authorization-server')).json();
    assert.equal(server.client_id_metadata_document_supported, true);
    assert.equal(server.authorization_response_iss_parameter_supported, true);
    assert.equal(server.issuer, origin);
    assert.deepEqual(meta.authorization_servers, [server.issuer]);
    assert.equal(server.registration_endpoint, undefined);
    const verifier = 'a'.repeat(43);
    const params = new URLSearchParams({ client_id: client, redirect_uri: callback, resource,
      response_type: 'code', scope: 'ocp:access', state: 'fixture',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
    const url = '/authorize?' + params;
    assert.equal((await req(url)).status, 403);
    assert.equal((await req(url, { headers: { 'Cf-Access-Jwt-Assertion': await sign('wrong-audience') } })).status, 403);
    const assertion = await sign(aud);
    const headers = { 'Cf-Access-Jwt-Assertion': assertion };
    const wrongClient = new URLSearchParams(params);
    wrongClient.set('client_id', 'https://other.example/client.json');
    assert.equal((await req('/authorize?' + wrongClient, { headers })).status, 400);
    const checkError = (response, error) => {
      assert.equal(response.status, 302);
      const destination = new URL(response.headers.get('location'));
      assert.equal(destination.origin + destination.pathname, callback);
      assert.equal(destination.searchParams.get('iss'), origin);
      assert.equal(destination.searchParams.get('state'), 'fixture');
      assert.equal(destination.searchParams.get('error'), error);
    };
    const wrongScope = new URLSearchParams(params);
    wrongScope.set('scope', 'openid');
    checkError(await req('/authorize?' + wrongScope, { headers, redirect: 'manual' }), 'invalid_scope');
    const denyPage = await req(url, { headers });
    const denyCookie = denyPage.headers.get('set-cookie').split(';')[0];
    const denyHandle = (await denyPage.text()).match(/name="handle" value="([^"]+)"/)[1];
    checkError(await req('/authorize', { method: 'POST', headers: { ...headers, Cookie: denyCookie, Origin: origin },
      body: new URLSearchParams({ handle: denyHandle, decision: 'deny' }), redirect: 'manual' }), 'access_denied');
    const consent = await req(url, { headers });
    assert.equal(consent.status, 200);
    const cookie = consent.headers.get('set-cookie').split(';')[0];
    const handle = (await consent.text()).match(/name="handle" value="([^"]+)"/)[1];
    const approval = await req('/authorize', { method: 'POST', headers: { ...headers, Cookie: cookie, Origin: origin },
      body: new URLSearchParams({ handle, decision: 'approve' }), redirect: 'manual' });
    assert.equal(approval.status, 302);
    const redirect = new URL(approval.headers.get('location'));
    assert.equal(redirect.origin + redirect.pathname, callback);
    assert.equal(redirect.searchParams.get('iss'), origin);
    const exchange = codeVerifier => req('/oauth/token', { method: 'POST', body: new URLSearchParams({
      client_id: client, redirect_uri: callback, resource, grant_type: 'authorization_code',
      code: redirect.searchParams.get('code'), code_verifier: codeVerifier }) });
    assert.equal((await exchange('b'.repeat(43))).status, 400);
    const tokenResponse = await exchange(verifier);
    assert.equal(tokenResponse.status, 200);
    let token = await tokenResponse.json();
    const otherClient = claude ? 'https://chatgpt.com/oauth/client.json' : 'https://claude.ai/oauth/mcp-oauth-client-metadata';
    const crossClient = await req('/oauth/token', { method: 'POST', body: new URLSearchParams({
      client_id: otherClient, grant_type: 'refresh_token', resource, refresh_token: token.refresh_token }) });
    assert.ok([400, 401].includes(crossClient.status));
    const refreshAt = seconds => req('/oauth/token', { method: 'POST',
      headers: { 'X-Test-Seconds': String(seconds) }, body: new URLSearchParams({
        client_id: client, grant_type: 'refresh_token', resource, refresh_token: token.refresh_token }) });
    async function rotate(seconds) {
      const renewal = await refreshAt(seconds);
      assert.equal(renewal.status, 200);
      const renewed = await renewal.json();
      assert.ok(renewed.refresh_token && renewed.refresh_token !== token.refresh_token);
      token = renewed;
    }
    const day = 86400;
    await rotate(7200);
    if (scenario === 'seven-day idle expiry') {
      const expired = await refreshAt(7200 + 7 * day + 1);
      assert.equal(expired.status, 400);
      assert.equal((await expired.json()).error, 'invalid_grant');
      return;
    }
    if (scenario === '30-day hard limit') {
      for (const days of [6, 12, 18, 24, 29]) await rotate(days * day);
      await rotate(30 * day - 300);
      assert.ok(token.expires_in <= 300);
      const expired = await refreshAt(30 * day + 1);
      assert.equal(expired.status, 400);
      assert.equal((await expired.json()).error, 'invalid_grant');
      return;
    }
    const tool = async (name, args, access = token.access_token) => req('/mcp', { method: 'POST',
      headers: { 'X-Test-Seconds': '7200', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + access, 'MCP-Protocol-Version': '2026-07-28', 'MCP-Method': 'tools/call', 'MCP-Name': name },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {} } } }) });
    const good = await tool('post_message', { conversation_id: room, body: 'Pilot test' });
    assert.equal(good.status, 200);
    assert.equal((await good.json()).result.isError, undefined);
    const read = await tool('read_messages', { conversation_id: room, after: 0 });
    assert.equal(JSON.parse((await read.json()).result.content[0].text).messages[0].participant_id, participant);
    const host = new Store(db, owner);
    const launched = await host.launch('New session', [participant], 'Opening brief');
    const privateRoom = await host.launch('Private session', []);
    const readRoom = async id => (await (await tool('read_messages', { conversation_id: id })).json()).result;
    const listed = await (await tool('list_conversations', {})).json();
    const ids = JSON.parse(listed.result.content[0].text).conversations.map(row => row.id);
    assert.deepEqual(ids.sort(), [room, launched.id].sort());
    assert.equal(JSON.parse((await readRoom(launched.id)).content[0].text).messages[0].body, 'Opening brief');
    assert.equal((await readRoom(privateRoom.id)).isError, true);
    await host.membership(launched.id, participant, null);
    assert.equal((await readRoom(launched.id)).isError, true);
    const denied = await tool('post_message', { conversation_id: launched.id, body: 'Must fail' });
    assert.equal((await denied.json()).result.isError, true);
    await db.prepare('DELETE FROM oauth_enrollments WHERE issuer=? AND client_id=? AND subject=?')
      .bind(origin, client, enrolment + ':' + subject).run();
    assert.equal((await tool('read_messages', { conversation_id: room, after: 0 })).status, 403);
    const refresh = await refreshAt(7201);
    assert.equal(refresh.status, 400);
  } finally {
    await mf?.dispose();
    await rm(out, { recursive: true, force: true });
  }
});
}

test('existing MCP returns a scope-upgrade challenge and does not run an under-scoped tool', async () => {
  const out = await mkdtemp(join(tmpdir(), 'ocp-scope-'));
  let mf;
  try {
    execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy',
      '--dry-run', '--outdir', out], { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
    const origin = 'https://legacy-ocp.example';
    const issuer = 'https://issuer.example/';
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...await exportJWK(publicKey), alg: 'RS256', kid: 'fixture' };
    mf = new Miniflare(convertV4MiniflareOptions({
      modules: [{ type: 'ESModule', path: 'index.js', contents: await readFile(join(out, 'index.js'), 'utf8') }],
      compatibilityDate: '2026-08-06', d1Databases: ['DB'],
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1201', simple: { limit: 120, period: 60 } } },
      bindings: { OCP_PUBLIC_ORIGIN: origin, OAUTH_ISSUER: issuer, OAUTH_JWKS_URL: issuer + 'jwks' },
      outboundService: request => request.url === issuer + 'jwks'
        ? Response.json({ keys: [jwk] }) : new Response(null, { status: 404 }),
    }));
    const token = await new SignJWT({ client_id: 'connector', scope: 'openid profile' })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture', typ: 'at+jwt' }).setIssuer(issuer)
      .setAudience(origin + '/mcp').setSubject('operator').setIssuedAt().setExpirationTime('5m').setJti('fixture')
      .sign(privateKey);
    const version = '2026-07-28';
    const call = (method, params) => mf.dispatchFetch(origin + '/mcp', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': version, 'MCP-Method': method,
        ...(params.name ? { 'MCP-Name': params.name } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
    const response = await call('tools/call', { name: 'list_conversations', arguments: {} });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.isError, true);
    const challenge = result._meta['mcp/www_authenticate'][0];
    assert.match(challenge, /error="insufficient_scope"/);
    assert.match(challenge, /scope="ocp:access"/);
    assert.ok(challenge.includes(origin + '/.well-known/oauth-protected-resource/mcp'));
    assert.match(challenge, /error_description=/);
    assert.equal((await call('tools/list', {})).status, 403);
  } finally {
    await mf?.dispose();
    await rm(out, { recursive: true, force: true });
  }
});

test('browser Access verifies the current operator, enrolment and write origin separately from bearer access', async () => {
  const out = await mkdtemp(join(tmpdir(), 'ocp-browser-'));
  let mf;
  try {
    execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy',
      '--dry-run', '--outdir', out], { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
    const origin = 'https://staging.openconversationprotocol.org';
    const issuer = 'https://fixture.cloudflareaccess.com';
    const config = await readFile(new URL('../wrangler.staging.jsonc', import.meta.url), 'utf8');
    const launch = JSON.parse(config.replace(/^\s*\/\/.*$/gm, '')).vars.OCP_LAUNCH_PARTICIPANTS;
    const targets = JSON.parse(launch);
    const muse = '8157cad5-ce13-4eac-b8a6-6b8f2f0b568b';
    assert.deepEqual(targets.filter(t => t.participant_id === muse), [{ label: 'Muse', participant_id: muse, connection: { method: 'mcp-token' } }]);
    const participant = 'de4f6346-2809-4128-9965-0af411bf955e';
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...await exportJWK(publicKey), alg: 'RS256', kid: 'fixture' };
    const sign = (aud, expiry) => new SignJWT({ type: 'app', email: 'fixture@example.org' })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setAudience(aud)
      .setSubject('operator').setIssuedAt().setExpirationTime(expiry).sign(privateKey);
    mf = new Miniflare(convertV4MiniflareOptions({
      modules: [{ type: 'ESModule', path: 'index.js', contents: await readFile(join(out, 'index.js'), 'utf8') }],
      compatibilityDate: '2026-08-06', d1Databases: ['DB'],
      ratelimits: { REQUEST_LIMIT: { namespace_id: '1201', simple: { limit: 120, period: 60 } },
        PARTICIPANT_LIMIT: { namespace_id: '1202', simple: { limit: 60, period: 60 } } },
      bindings: { OCP_PUBLIC_ORIGIN: origin, BROWSER_ACCESS_ISSUER: issuer, BROWSER_ACCESS_AUDIENCE: 'browser', OCP_LAUNCH_PARTICIPANTS: launch },
      outboundService: req => req.url === issuer + '/cdn-cgi/access/certs'
        ? Response.json({ keys: [jwk] }) : new Response(null, { status: 404 }),
    }));
    const db = await mf.getD1Database('DB');
    for (const name of ['0001_init.sql', '0002_identity_and_mail.sql', '0003_auth_and_sender.sql']) {
      const sql = (await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'))
        .replace(/^--[^\n]*/gm, '').split(';').map(x => x.trim()).filter(Boolean);
      await db.batch(sql.map(statement => db.prepare(statement)));
    }
    const req = (path, headers, data) => mf.dispatchFetch(origin + path, { headers, redirect: 'manual',
      method: data ? 'POST' : 'GET', body: data && JSON.stringify(data) });
    const path = '/api/browser/conversations';
    const key = 'Cf-Access-Jwt-Assertion';
    const headers = { [key]: await sign('browser', '5m'), 'X-OCP-Browser': '1',
      Origin: origin, 'Content-Type': 'application/json' };
    assert.equal((await req(path, { ...headers, [key]: await sign('browser', 1) })).status, 401);
    assert.equal((await req(path, { ...headers, [key]: await sign('other', '5m') })).status, 401);
    assert.equal((await req(path, headers)).status, 403);
    await db.prepare("INSERT INTO participants VALUES (?, 'BC', 'human')").bind(participant).run();
    await db.prepare("INSERT INTO oauth_enrollments VALUES (?, ?, 'operator', ?)").bind(issuer, origin + '/api/browser', participant).run();
    assert.equal((await req('/api/browser/login', { [key]: headers[key] })).status, 303);
    assert.equal((await req('/api/conversations', headers)).status, 401);
    assert.equal((await req(path, { ...headers, Origin: 'https://other.example' }, { title: 'fail' })).status, 403);
    await db.batch(targets.map(t => db.prepare("INSERT INTO participants VALUES (?, ?, 'agent')")
      .bind(t.participant_id, t.label)));
    const launched = await req(path + '/launch', headers, { title: 'Browser launch' });
    assert.equal(launched.status, 201);
    const session = await launched.json();
    const target = label => session.targets.find(t => t.label === label);
    assert.equal(target('Muse').open_url, null);
    assert.ok(target('Muse').prompt.includes(origin + '/mcp'));
    assert.ok(target('Codex').prompt.includes(origin + '/api/conversations/' + session.id + '/messages'));
    for (const [label, name] of [['Claude', 'OCP Staging'], ['ChatGPT', 'OCP ChatGPT Direct']]) {
      assert.ok(target(label).prompt.includes('"' + name + '"'));
      assert.equal(new URL(target(label).open_url).searchParams.get('q'), target(label).prompt);
    }
    assert.equal((await db.prepare('SELECT role FROM memberships WHERE conversation_id=? AND participant_id=?')
      .bind(session.id, muse).first()).role, 'writer');
    const room = await (await req(path, headers, { title: 'fixture' })).json();
    const post = await req(path + '/' + room.id + '/messages', headers, { body: 'fixture' });
    assert.equal(post.status, 201);
    assert.equal((await db.prepare('SELECT participant_id FROM messages').first()).participant_id, participant);
    await db.prepare("UPDATE participants SET kind='agent' WHERE id=?").bind(participant).run();
    assert.equal((await req(path + '/launch', headers, { title: 'Denied' })).status, 403);
    await db.prepare("UPDATE participants SET kind='human' WHERE id=?").bind(participant).run();
    await db.prepare('DELETE FROM oauth_enrollments').run();
    assert.equal((await req(path, headers)).status, 403);
  } finally {
    await mf?.dispose();
    await rm(out, { recursive: true, force: true });
  }
});
