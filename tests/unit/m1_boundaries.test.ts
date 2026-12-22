import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { z } from 'zod';

import { RequestDto, validateRequest } from '../../src/lib/decorators/validation_decorators.js';
import { CredentialCipher } from '../../src/platform/security/credential_cipher.js';
import { McpEgressPolicy } from '../../src/platform/security/mcp_egress_policy.js';

test('validation passes the parsed DTO, calls once and preserves receiver and rejection', async () => {
  let parses = 0;
  const input = z.object({
    value: z.string().trim().transform((value) => {
      parses++;
      return value.toUpperCase();
    }),
    count: z.int().default(4),
  });
  const failure = new Error('handler failure');
  class Controller {
    calls = 0;

    @validateRequest(input)
    async handle(dto: RequestDto<z.output<typeof input>>) {
      this.calls++;
      if (dto.value.value === 'FAIL') {
        throw failure;
      }
      return dto.value;
    }
  }

  const controller = new Controller();
  assert.deepEqual(await controller.handle(new RequestDto({ value: ' name ' })), { value: 'NAME', count: 4 });
  assert.throws(() => controller.handle(new RequestDto({ value: 123 })), { code: 'invalid_input' });
  await assert.rejects(controller.handle(new RequestDto({ value: ' fail ' })), (error) => error === failure);
  assert.equal(controller.calls, 2);
  assert.equal(parses, 2);
});

test('credential encryption authenticates the ciphertext, key and credential identity', () => {
  const cipher = new CredentialCipher(randomBytes(32).toString('base64url'), 'test');
  const secret = 'generated-test-credential';
  const first = cipher.encrypt(secret, 'tenant-a/credential-a');
  const second = cipher.encrypt(secret, 'tenant-a/credential-a');
  assert.notEqual(first.encrypted_secret, second.encrypted_secret);
  assert.equal(cipher.decrypt(first.encrypted_secret, 'test', 'tenant-a/credential-a'), secret);
  assert.throws(() => cipher.decrypt(first.encrypted_secret, 'other', 'tenant-a/credential-a'), { code: 'upstream_unavailable' });
  assert.throws(() => cipher.decrypt(first.encrypted_secret, 'test', 'tenant-a/credential-b'), { code: 'upstream_unavailable' });

  const tampered = Buffer.from(first.encrypted_secret, 'base64url');
  tampered.writeUInt8(tampered.readUInt8(28) ^ 1, 28);
  assert.throws(() => cipher.decrypt(
    tampered.toString('base64url'), 'test', 'tenant-a/credential-a',
  ), { code: 'upstream_unavailable' });
});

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
