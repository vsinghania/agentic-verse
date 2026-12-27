import assert from 'node:assert/strict';
import { test } from 'node:test';

import { McpEgressPolicy } from '../../src/mcp_server/adapters/mcp_egress_policy.js';

function createPolicy(origins: string[], allow_loopback: boolean) {
  const approved = new Set(origins);
  return new McpEgressPolicy({ isOriginEnabled: async (origin) => approved.has(origin) }, allow_loopback);
}

test('MCP egress checks exact origins and classifies connection addresses', async () => {
  const approved = ['https://trusted.example', 'http://trusted.example', 'https://10.0.0.1', 'http://127.0.0.1:5000'];
  const production = createPolicy(approved, false);
  assert.equal((await production.requireEndpoint('https://trusted.example/mcp')).pathname, '/mcp');
  for (const endpoint of [
    'https://other.example/mcp',
    'https://trusted.example:444/mcp',
    'http://trusted.example/mcp',
    'https://user:secret@trusted.example/mcp',
    'https://trusted.example/mcp?token=value',
    'https://trusted.example/mcp#fragment',
    'https://10.0.0.1/mcp',
    'http://127.0.0.1:5000/mcp',
  ]) {
    await assert.rejects(production.requireEndpoint(endpoint), { code: 'invalid_input' }, endpoint);
  }
  const development = createPolicy(['http://127.0.0.1:5000'], true);
  assert.equal((await development.requireEndpoint('http://127.0.0.1:5000/mcp')).hostname, '127.0.0.1');
  await assert.rejects(development.requireEndpoint('http://127.0.0.1:5001/mcp'), { code: 'invalid_input' });
  await assert.rejects(createPolicy([], true).requireEndpoint('http://127.0.0.1:5000/mcp'), { code: 'invalid_input' });

  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '168.63.129.16', '::1', 'fc00::1', '::ffff:127.0.0.1', '64:ff9b::127.0.0.1']) {
    assert.equal(McpEgressPolicy.isPublicAddress(address), false, address);
  }
  assert.equal(McpEgressPolicy.isPublicAddress('1.1.1.1'), true);
  assert.equal(McpEgressPolicy.isPublicAddress('2606:4700:4700::1111'), true);
});

test('origin admission accepts only canonical destinations the egress policy can use', () => {
  const production = createPolicy([], false);
  for (const origin of ['https://mcp.example.com', 'https://mcp.example.com:8443']) {
    production.requireOrigin(origin);
  }
  for (const origin of [
    '',
    'https://*.example.com',
    '*://mcp.example.com',
    'http://mcp.example.com',
    'https://MCP.example.com',
    'https://mcp.example.com/',
    'https://mcp.example.com:443',
    'https://mcp.example.com/mcp',
    'https://mcp.example.com?a=b',
    'https://mcp.example.com#a',
    'https://user:secret@mcp.example.com',
    'https://localhost',
    'https://169.254.169.254',
    'https://[::1]',
    'http://127.0.0.1:5000',
    `https://${'a.'.repeat(260)}example`,
  ]) {
    assert.throws(() => production.requireOrigin(origin), { code: 'invalid_input' }, origin);
  }
  createPolicy([], true).requireOrigin('http://127.0.0.1:5000');
});

test('egress reads approval on every check and hides registry failures', async () => {
  let approved = false;
  const live = new McpEgressPolicy({ isOriginEnabled: async () => approved }, false);
  const endpoint = 'https://trusted.example/mcp';
  await assert.rejects(live.requireEndpoint(endpoint), { code: 'invalid_input' });
  approved = true;
  await live.requireEndpoint(endpoint);
  approved = false;
  await assert.rejects(live.requireEndpoint(endpoint), { code: 'invalid_input' });

  const broken = new McpEgressPolicy({ isOriginEnabled: async () => { throw new Error('private detail'); } }, false);
  await assert.rejects(broken.requireEndpoint(endpoint), {
    code: 'upstream_unavailable',
    message: 'MCP egress approval is unavailable',
  });
});
