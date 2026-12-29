import { createHash, randomBytes } from 'node:crypto';

/** Opaque bearer keys. The prefix names the plane that a key belongs to. Only its digest is ever stored. */
export class ApiKey {
  constructor(private readonly prefix: 'avk' | 'avo') {}

  generate(): { api_key: string; key_digest: string } {
    const api_key = `${this.prefix}_${randomBytes(32).toString('base64url')}`;
    return { api_key, key_digest: this.digest(api_key) };
  }

  /** Returns nothing for a missing or malformed header, and for a key of another plane. */
  digestBearer(authorization: string | undefined): string | undefined {
    const [scheme, api_key, ...rest] = authorization?.split(' ') ?? [];
    if (scheme?.toLowerCase() !== 'bearer' || api_key === undefined || rest.length > 0) {
      return undefined;
    }
    const secret = api_key.startsWith(`${this.prefix}_`) ? api_key.slice(this.prefix.length + 1) : '';
    return /^[A-Za-z0-9_-]{43}$/.test(secret) ? this.digest(api_key) : undefined;
  }

  private digest(api_key: string): string {
    return createHash('sha256').update(api_key).digest('hex');
  }
}
