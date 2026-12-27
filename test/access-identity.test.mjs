import test from 'node:test';
import assert from 'node:assert/strict';
import { identifyOperator } from '../src/access-identity.ts';

test('Access identity fails closed before contacting an untrusted issuer', async () => {
  const request = new Request('https://example.com/', {
    headers: { 'Cf-Access-Jwt-Assertion': 'invalid' },
  });
  const config = {
    PILOT_ACCESS_ISSUER: 'https://team.cloudflareaccess.com.example.org',
    PILOT_ACCESS_AUDIENCE: 'test',
  };
  assert.equal(await identifyOperator(request, config), null);
  config.PILOT_ACCESS_ISSUER = 'https://team.cloudflareaccess.com';
  assert.equal(await identifyOperator(new Request(request.url), config), null);
  assert.equal(await identifyOperator(request, {}), null);
});
