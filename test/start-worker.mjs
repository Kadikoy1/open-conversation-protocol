import { spawn } from 'node:child_process';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'ocp-test-'));
const shared = ['--persist-to', state];
const admin = 'e'.repeat(64);
const launch = [
  { label: 'ChatGPT', connection: {"method":"connector","name":"OCP ChatGPT Direct"}, participant_id: '00000000-0000-4000-8000-0000000000a1', open_url: 'https://chatgpt.com/?q=' },
  { label: 'Claude', connection: {"method":"connector","name":"OCP Staging"}, participant_id: '00000000-0000-4000-8000-0000000000a3', open_url: 'https://claude.ai/new?q=' },
  { label: 'Muse', connection: {"method":"mcp-token"}, participant_id: '00000000-0000-4000-8000-0000000000a4' },
  { label: 'Codex', connection: {"method":"rest-token"}, participant_id: '00000000-0000-4000-8000-0000000000a2' },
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
  const rows = launch.map(target =>
    "('" + target.participant_id + "','" + target.label + "','" + (['Codex', 'Muse'].includes(target.label) ? 'agent' : 'app') + "')");
  child = run(['d1', 'execute', 'DB', '--local', ...shared, '--command',
    'INSERT INTO participants(id,display_name,kind) VALUES ' + rows.join(',')]);
  await wait(child);
  child = run(['dev', '--local', '--ip', '127.0.0.1', '--port', '8797', ...shared,
    '--var', 'OCP_ADMIN_TOKEN:' + admin, '--var', 'AGENTMAIL_WEBHOOK_SECRET:' + webhook,
    '--var', 'OCP_PUBLIC_ORIGIN:https://ocp.example.com', '--var', 'OAUTH_ISSUER:https://issuer.example.com',
    '--var', 'OAUTH_JWKS_URL:https://issuer.example.com/jwks',
    '--var', 'OCP_LAUNCH_PARTICIPANTS:' + JSON.stringify(launch)]);
  await wait(child);
} finally {
  rmSync(state, { recursive: true, force: true });
}
