import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

import { ServiceUnavailableError } from '../lib/app_error.js';

export class CredentialCipher {
  private readonly key: Buffer;

  constructor(encoded_key: string, private readonly key_id: string) {
    this.key = Buffer.from(encoded_key, 'base64url');
    if (this.key.length !== 32 || this.key.toString('base64url') !== encoded_key) {
      throw new Error('Invalid credential encryption key');
    }
  }

  encrypt(secret: string, identity: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(identity));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return {
      encryption_key_id: this.key_id,
      encrypted_secret: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url'),
    };
  }

  /** A keyed digest for comparing secret-bearing values. Nobody without the key can test a guess against it. */
  fingerprint(value: string, purpose: string): { digest: string; key_id: string } {
    const key = Buffer.from(hkdfSync('sha256', this.key, Buffer.alloc(0), purpose, 32));
    return { digest: createHmac('sha256', key).update(value).digest('hex'), key_id: this.key_id };
  }

  decrypt(encrypted_secret: string, key_id: string, identity: string): string {
    try {
      const data = Buffer.from(encrypted_secret, 'base64url');
      if (key_id !== this.key_id || data.length <= 28 || data.toString('base64url') !== encrypted_secret) {
        throw new Error('Invalid credential envelope');
      }
      const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
      decipher.setAAD(Buffer.from(identity));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    } catch (cause) {
      throw new ServiceUnavailableError('Credential is unavailable', { cause });
    }
  }
}
