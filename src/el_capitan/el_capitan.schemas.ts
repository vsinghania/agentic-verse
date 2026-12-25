import { z } from 'zod';

import { InvalidConfigurationError } from '../platform/config/config.js';
import type { ElCapitanCredentials, TenantMapping } from './el_capitan.types.js';

const endpoint = z.string().max(2048).refine((value) => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === 'https:' ||
    url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) &&
    !url.username && !url.password && !url.search && !url.hash;
});
const credentials = z.strictObject({ endpoint, api_key: z.string().min(1).max(512) });
const broker_url = z.string().max(2048).refine((value) => {
  const url = URL.parse(value);
  return url !== null && url.username.length > 0 && url.password.length > 0 && !url.hash &&
    (url.protocol === 'amqps:' || url.protocol === 'amqp:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
});
const definition = {
  definition_version_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/),
};
const mapping = z.strictObject({
  session_definition: z.strictObject({
    ...definition,
    suspension_timeout_ms: z.int().min(1).max(9_223_372_036_854).optional(),
  }).optional(),
  tenant_id: z.uuid(),
  el_capitan_tenant_id: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/),
  ...definition,
  credentials,
  broker_url: broker_url.optional(),
  concurrency: z.int().min(1).max(8).default(1),
}) satisfies z.ZodType<TenantMapping>;

export class ElCapitanConfig {
  static parseMappings(env: NodeJS.ProcessEnv, role: 'coordinator' | 'worker'): TenantMapping[] {
    const result = z.array(mapping).min(1).max(16).safeParse(this.readJson(env.EL_CAPITAN_TENANTS, 'EL_CAPITAN_TENANTS'));
    if (!result.success || !this.isValidMappingSet(result.data, role)) {
      throw new InvalidConfigurationError(['EL_CAPITAN_TENANTS']);
    }
    return result.data;
  }

  static parseSetup(env: NodeJS.ProcessEnv): ElCapitanCredentials {
    const result = credentials.safeParse({ endpoint: env.EL_CAPITAN_ENDPOINT, api_key: env.EL_CAPITAN_API_KEY });
    if (!result.success) {
      throw new InvalidConfigurationError(['EL_CAPITAN_ENDPOINT', 'EL_CAPITAN_API_KEY']);
    }
    return result.data;
  }

  private static isValidMappingSet(mappings: TenantMapping[], role: 'coordinator' | 'worker'): boolean {
    const av_ids = new Set<string>();
    const ec_ids = new Set<string>();
    const version_ids = new Set<string>();
    const keys = new Set<string>();
    const broker_users = new Set<string>();
    let aggregate_concurrency = 0;
    for (const entry of mappings) {
      if (av_ids.has(entry.tenant_id) || ec_ids.has(entry.el_capitan_tenant_id) ||
          version_ids.has(entry.definition_version_id) || keys.has(entry.credentials.api_key)) {
        return false;
      }
      av_ids.add(entry.tenant_id);
      ec_ids.add(entry.el_capitan_tenant_id);
      version_ids.add(entry.definition_version_id);
      if (entry.session_definition) {
        if (version_ids.has(entry.session_definition.definition_version_id)) {
          return false;
        }
        version_ids.add(entry.session_definition.definition_version_id);
      }
      keys.add(entry.credentials.api_key);
      aggregate_concurrency += entry.concurrency;
      if (role === 'worker') {
        if (!entry.broker_url) {
          return false;
        }
        const url = new URL(entry.broker_url);
        const broker_user = JSON.stringify([url.host, url.username]);
        if (broker_users.has(broker_user)) {
          return false;
        }
        broker_users.add(broker_user);
      }
    }
    return aggregate_concurrency <= 32;
  }

  private static readJson(value: string | undefined, field: string): unknown {
    try {
      if (!value || Buffer.byteLength(value) > 48 * 1024) {
        throw new Error('Invalid configuration length');
      }
      return JSON.parse(value);
    } catch {
      throw new InvalidConfigurationError([field]);
    }
  }
}
