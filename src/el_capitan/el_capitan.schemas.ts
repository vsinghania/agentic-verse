import { z } from 'zod';

import { ValidationError } from '../lib/app_error.js';
import type { JsonValue } from '../lib/json.types.js';
import { Config, InvalidConfigurationError } from '../platform/config/config.js';
import type {
  ElCapitanConnectionInput, ElCapitanMappingSettings, EngineAccess, MappingCredentialsInput, MappingUpdateInput,
} from './el_capitan.types.js';
import { MappingTransport } from './mapping_transport.js';

export const MAX_MAPPING_INPUT_BYTES = 48 * 1024;
export const MAX_ACTIVE_MAPPINGS = 16;

const endpoint = z.string().max(2048).refine((value) => {
  const url = URL.parse(value);
  return url !== null && MappingTransport.isKnownEndpoint(url) &&
    !url.username && !url.password && !url.search && !url.hash;
});
const api_key = z.string().min(1).max(512);
const credentials = z.strictObject({ endpoint, api_key });
export const broker_url = z.string().max(2048).regex(/^[^\s\\#]+$/).refine((value) => {
  const url = URL.parse(value);
  return url !== null && url.username.length > 0 && url.password.length > 0 && isDecodable(url) &&
    MappingTransport.isKnownBroker(url);
});
const definition = {
  definition_version_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/),
};
const session_definition = z.strictObject({
  ...definition,
  suspension_timeout_ms: z.int().min(1).max(9_223_372_036_854).optional(),
}).optional();
export const concurrency_per_subscription = z.int().min(1).max(8);
// Its replacement counts differently, so the retired name is reported and never read as an alias.
const RETIRED_CONCURRENCY_FIELD = 'concurrency';
const el_capitan_tenant_id = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/);

// The SDK's own rule. Checking it at ingress refuses a request before anything is reserved or read.
export const supplied_api_key = z.string().regex(/^[!-~]{1,256}$/);

export const el_capitan_connection = z.strictObject({
  endpoint: endpoint.optional(),
  api_key: supplied_api_key,
  concurrency_per_subscription: concurrency_per_subscription.default(1),
}) satisfies z.ZodType<ElCapitanConnectionInput>;

const mapping_settings = z.strictObject({
  session_definition,
  tenant_id: z.uuid(),
  el_capitan_tenant_id,
  ...definition,
  credentials,
  broker_url,
  concurrency_per_subscription: concurrency_per_subscription.default(1),
}) satisfies z.ZodType<ElCapitanMappingSettings>;

export const mapping_credentials = z.strictObject({ api_key, broker_url }) satisfies z.ZodType<MappingCredentialsInput>;
const mapping_update = z.strictObject({
  concurrency_per_subscription: concurrency_per_subscription.optional(),
  session_definition,
}).refine((value) => value.concurrency_per_subscription !== undefined || value.session_definition !== undefined) satisfies
  z.ZodType<MappingUpdateInput>;

const stored_configuration = z.strictObject({
  endpoint,
  ...definition,
  session_definition,
  concurrency_per_subscription,
});
export type StoredMappingConfiguration = z.infer<typeof stored_configuration>;

function isDecodable(url: URL): boolean {
  try {
    decodeURIComponent(`${url.username}${url.password}${url.pathname}`);
    return true;
  } catch {
    return false;
  }
}

/** Decodes operator input. Failures name fields only, because any value can be a secret. */
export class ElCapitanInput {
  static parseSetup(env: NodeJS.ProcessEnv): EngineAccess {
    const result = credentials.safeParse({ endpoint: env.EL_CAPITAN_ENDPOINT, api_key: env.EL_CAPITAN_API_KEY });
    if (!result.success) {
      throw new InvalidConfigurationError(['EL_CAPITAN_ENDPOINT', 'EL_CAPITAN_API_KEY']);
    }
    const transport = new MappingTransport(Config.parseLocalComposeTransport(env));
    if (!transport.isEndpointAllowed(result.data.endpoint)) {
      throw new InvalidConfigurationError(
        ['EL_CAPITAN_ENDPOINT'],
        'This endpoint needs ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT=true',
      );
    }
    return transport.resolveAccess(result.data);
  }

  static parseMapping(text: string): ElCapitanMappingSettings {
    return this.parse(mapping_settings, text);
  }

  static parseMappings(text: string): ElCapitanMappingSettings[] {
    return this.parse(z.array(mapping_settings).min(1).max(MAX_ACTIVE_MAPPINGS), text);
  }

  static parseCredentials(text: string): MappingCredentialsInput {
    return this.parse(mapping_credentials, text);
  }

  static parseUpdate(text: string): MappingUpdateInput {
    return this.parse(mapping_update, text);
  }

  private static parse<Output>(schema: z.ZodType<Output>, text: string): Output {
    const result = schema.safeParse(this.readJson(text));
    if (!result.success) {
      if (this.hasRetiredConcurrency(result.error)) {
        throw new ValidationError(
          'Invalid mapping input: concurrency was replaced by concurrency_per_subscription, which applies to each definition',
        );
      }
      const fields = new Set(result.error.issues.map((issue) => issue.path.join('.') || 'input'));
      throw new ValidationError(`Invalid mapping input: ${Array.from(fields).join(', ')}`);
    }
    return result.data;
  }

  private static hasRetiredConcurrency(error: z.ZodError): boolean {
    return error.issues.some((issue) =>
      issue.code === 'unrecognized_keys' && issue.keys.includes(RETIRED_CONCURRENCY_FIELD)
    );
  }

  private static readJson(text: string): unknown {
    try {
      if (Buffer.byteLength(text) > MAX_MAPPING_INPUT_BYTES) {
        throw new Error('Mapping input is too large');
      }
      return JSON.parse(text);
    } catch {
      throw new ValidationError('Mapping input must be a JSON document of at most 48 KiB');
    }
  }
}

/** Splits a mapping into its public configuration and its secret credentials, and validates both when read back. */
export class ElCapitanMappingCodec {
  static encodeConfiguration(settings: ElCapitanMappingSettings): JsonValue {
    const session = settings.session_definition;
    return {
      endpoint: settings.credentials.endpoint,
      definition_version_id: settings.definition_version_id,
      content_hash: settings.content_hash,
      concurrency_per_subscription: settings.concurrency_per_subscription,
      ...(session ? {
        session_definition: {
          definition_version_id: session.definition_version_id,
          content_hash: session.content_hash,
          ...(session.suspension_timeout_ms === undefined ? {} : { suspension_timeout_ms: session.suspension_timeout_ms }),
        },
      } : {}),
    };
  }

  static encodeCredentials(settings: ElCapitanMappingSettings): JsonValue {
    return { api_key: settings.credentials.api_key, broker_url: settings.broker_url };
  }

  static decodeConfiguration(value: unknown): StoredMappingConfiguration | undefined {
    const result = stored_configuration.safeParse(value);
    return result.success ? result.data : undefined;
  }

  static decodeCredentials(value: unknown): MappingCredentialsInput | undefined {
    const result = mapping_credentials.safeParse(value);
    return result.success ? result.data : undefined;
  }
}
