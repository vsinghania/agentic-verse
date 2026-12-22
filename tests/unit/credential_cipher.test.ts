import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { CredentialCipher } from '../../src/credential/credential_cipher.js';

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
