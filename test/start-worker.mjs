import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'ocp-test-'));
const shared = ['--persist-to', state];
const admin = 'e'.repeat(64);
const launch = [
  { label: 'ChatGPT', participant_id: '00000000-0000-4000-8000-0000000000a1', open_url: 'https://chatgpt.com/?q=' },
  { label: 'Codex', participant_id: '00000000-0000-4000-8000-0000000000a2' },
];
const webhook = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const run = args => spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], { stdio: 'inherit' });
let child;
function wait(process) {
  return new Promise((resolve, reject) => {
    process.on('error', reject);
    process.on('exit', code => code === 0 ? resolve() : reject(new Error('Wrangler exited with ' + code)));
  });
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => child?.kill());
}
try {
  child = run(['d1', 'migrations', 'apply', 'DB', '--local', ...shared]);
  await wait(child);
  child = run(['d1', 'execute', 'DB', '--local', ...shared, '--command',
    "INSERT INTO participants(id,display_name,kind) VALUES ('" + launch[0].participant_id + "','ChatGPT','llm'),('"
    + launch[1].participant_id + "','Codex','agent')"]);
  await wait(child);
  const sql = [];
  for (const digit of ['1', '2', '3']) {
    const id = '00000000-0000-4000-8000-0000000000b' + digit;
    const digest = createHash('sha256').update('ocp_' + digit.repeat(64)).digest('hex');
    sql.push("INSERT INTO participants VALUES ('" + id + "','Browser Tester " + digit + "','human')");
    sql.push("INSERT INTO oauth_enrollments(issuer,client_id,subject,participant_id) VALUES ('https://issuer.example.com','browser-client','browser-" + digit + "','" + id + "')");
    sql.push("INSERT INTO browser_sessions VALUES ('" + digest + "',2000000000,'https://issuer.example.com','browser-client','browser-" + digit + "')");
  }
  child = run(['d1', 'execute', 'DB', '--local', ...shared, '--command', sql.join(';')]);
  await wait(child);
  child = run(['dev', '--local', '--ip', '127.0.0.1', '--port', '8797', ...shared,
    '--var', 'OCP_ADMIN_TOKEN:' + admin, '--var', 'AGENTMAIL_WEBHOOK_SECRET:' + webhook,
    '--var', 'OCP_PUBLIC_ORIGIN:https://ocp.example.com', '--var', 'OAUTH_ISSUER:https://issuer.example.com',
    '--var', 'OAUTH_JWKS_URL:https://issuer.example.com/jwks',
    '--var', 'OAUTH_AUTHORIZATION_URL:https://issuer.example.com/authorize',
    '--var', 'OAUTH_TOKEN_URL:https://issuer.example.com/oauth/token',
    '--var', 'OCP_BROWSER_CLIENT_ID:browser-client',
    '--var', 'OCP_LAUNCH_PARTICIPANTS:' + JSON.stringify(launch)]);
  await wait(child);
} finally {
  rmSync(state, { recursive: true, force: true });
}
