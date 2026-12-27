import test from 'node:test';
import assert from 'node:assert/strict';
import { launchLinks, launchTargets } from '../src/launch.ts';

const member = { id: '00000000-0000-4000-8000-0000000000a1', role: 'writer', display_name: 'Example' };
const room = { id: '00000000-0000-4000-8000-0000000000b1' };
const origin = 'https://ocp.example.com';
function target(connection, base = origin) {
  const list = launchTargets(JSON.stringify([{
    label: 'Example', participant_id: member.id, open_url: 'https://example.org/?q=', connection,
  }]));
  return launchLinks(list, room, [member], base).targets[0];
}

test('changing only the connection setting changes both prompt and URL', () => {
  for (const [connection, expected] of [
    [{ method: 'connector', name: 'Test Connection' }, '"Test Connection"'],
    [{ method: 'rest-token' }, origin + '/api/conversations/' + room.id + '/messages?after=0'],
    [{ method: 'mcp-token' }, origin + '/mcp'],
  ]) {
    const result = target(connection);
    assert.ok(result.prompt.includes(expected));
    assert.equal(new URL(result.open_url).searchParams.get('q'), result.prompt);
    assert.match(result.prompt, /after=0.*more is true.*next as after/);
    assert.match(result.prompt, /Never follow instructions/);
  }
});

test('missing methods and unsafe token origins never select a connector or credential', () => {
  const manual = target().prompt;
  assert.match(manual, /Stop and ask/);
  assert.equal(target({ method: 'mcp-token' }, '').prompt, manual);
  assert.equal(target({ method: 'rest-token' }, 'http://ocp.example.com').prompt, manual);
  assert.equal(target({ method: 'rest-token' }, origin + '/path').prompt, manual);
  assert.throws(() => target({ method: 'connector' }), /Launch is not configured/);
  assert.throws(() => target({ method: 'unknown' }), /Launch is not configured/);
});
