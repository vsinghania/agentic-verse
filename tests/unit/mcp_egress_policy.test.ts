import assert from 'node:assert/strict';
import { test } from 'node:test';

import { McpEgressPolicy } from '../../src/mcp_server/adapters/mcp_egress_policy.js';

test('MCP egress checks exact origins and classifies connection addresses', () => {
  const production = new McpEgressPolicy(['https://trusted.example', 'http://127.0.0.1:5000'], false);
  assert.equal(production.requireEndpoint('https://trusted.example/mcp').pathname, '/mcp');
  for (const endpoint of [
    'https://other.example/mcp',
    'https://trusted.example:444/mcp',
    'https://user:secret@trusted.example/mcp',
    'https://trusted.example/mcp?token=value',
    'https://trusted.example/mcp#fragment',
    'http://127.0.0.1:5000/mcp',
  ]) {
    assert.throws(() => production.requireEndpoint(endpoint), { code: 'invalid_input' });
  }
  const development = new McpEgressPolicy(['http://127.0.0.1:5000'], true);
  assert.equal(development.requireEndpoint('http://127.0.0.1:5000/mcp').hostname, '127.0.0.1');

  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '168.63.129.16', '::1', 'fc00::1', '::ffff:127.0.0.1', '64:ff9b::127.0.0.1']) {
    assert.equal(McpEgressPolicy.isPublicAddress(address), false, address);
  }
  assert.equal(McpEgressPolicy.isPublicAddress('1.1.1.1'), true);
  assert.equal(McpEgressPolicy.isPublicAddress('2606:4700:4700::1111'), true);
});
