import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { CredentialCipher } from '../../src/credential/credential_cipher.js';

test('a fingerprint depends on the value, its purpose and the key', () => {
  const key = randomBytes(32).toString('base64url');
  const cipher = new CredentialCipher(key, 'test');
  const { digest, key_id } = cipher.fingerprint('value', 'purpose');
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(key_id, 'test');
  assert.equal(new CredentialCipher(key, 'other').fingerprint('value', 'purpose').digest, digest);
  for (const other of [
    cipher.fingerprint('other', 'purpose'),
    cipher.fingerprint('value', 'other'),
    new CredentialCipher(randomBytes(32).toString('base64url'), 'test').fingerprint('value', 'purpose'),
  ]) {
    assert.notEqual(other.digest, digest);
  }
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
