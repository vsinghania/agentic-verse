import type { LevelWithSilent } from 'pino';
import { z } from 'zod';

const integerSetting = (minimum: number, maximum: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(minimum).max(maximum));

const MAX_ALLOWED_ENDPOINTS = 16;

/** An HTTP(S) URL without credentials, query or fragment. */
const isPlainHttpUrl = (value: string): boolean => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username && !url.password && !url.search && !url.hash;
};

// Ignoring these would silently drop an operator's previous configuration during an upgrade.
const RETIRED_SETTINGS = [
  {
    names: ['MCP_ALLOWED_ORIGINS', 'MCP_IDEMPOTENT_TOOL_IDS'],
    guidance: 'Unset retired settings and configure MCP origins and tool idempotency through the API. ' +
      'See docs/m1_control_plane.md',
  },
  {
    names: ['EL_CAPITAN_TENANTS'],
    guidance: 'Import the mappings with the tenant-mapping command, then unset EL_CAPITAN_TENANTS. ' +
      'See docs/tenant_mappings.md',
  },
];

const local_compose_settings = {
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
};
const local_compose_schema = z.object(local_compose_settings);

const environment_schema = z.object({
  ...local_compose_settings,
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: integerSetting(0, 65_535).prefault('3000'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().trim().refine((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      (url.protocol === 'postgres:' || url.protocol === 'postgresql:') &&
      url.hostname.length > 0 &&
      url.pathname.length > 1
    );
  }),
  CREDENTIAL_ENCRYPTION_KEY: z.string().regex(/^[A-Za-z0-9_-]{43}$/).refine((value) =>
    Buffer.from(value, 'base64url').toString('base64url') === value
  ).optional(),
  CREDENTIAL_ENCRYPTION_KEY_ID: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).default('local-v1'),
  EL_CAPITAN_ALLOWED_ENDPOINTS: z.string().default('').transform((value) =>
    value.split(',').map((endpoint) => endpoint.trim()).filter((endpoint) => endpoint.length > 0)
  ).pipe(z.array(z.string().max(2048).refine(isPlainHttpUrl)).max(MAX_ALLOWED_ENDPOINTS)),
  EL_CAPITAN_ENDPOINT: z.string().max(2048).refine(isPlainHttpUrl).optional(),
  TENANT_MAPPING_REFRESH_MS: integerSetting(100, 60_000).prefault('5000'),
  MCP_ALLOW_LOOPBACK: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  OPENAI_API_KEY: z.string().min(1).max(512).regex(/^[!-~]+$/).optional(),
  MCP_TOOL_TIMEOUT_MS: integerSetting(100, 60_000).prefault('10000'),
  MCP_DISCOVERY_TIMEOUT_MS: integerSetting(100, 10_000).prefault('5000'),
  DB_POOL_MAX: integerSetting(1, 50).prefault('5'),
  DB_CONNECT_TIMEOUT_MS: integerSetting(1, 10_000).prefault('1000'),
  DB_QUERY_TIMEOUT_MS: integerSetting(1, 10_000).prefault('1000'),
  OTEL_SERVICE_NAME: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/).default('agenticverse'),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.string().max(2048).refine(isPlainHttpUrl).optional(),
  SHUTDOWN_TIMEOUT_MS: integerSetting(1, 60_000).prefault('10000'),
});

export interface DatabaseConfig {
  url: string;
  pool_max: number;
  connect_timeout_ms: number;
  query_timeout_ms: number;
}

export class InvalidConfigurationError extends Error {
  constructor(readonly fields: readonly string[], readonly guidance?: string) {
    super(`Invalid environment settings: ${fields.join(', ')}${guidance ? `. ${guidance}` : ''}`);
    this.name = 'InvalidConfigurationError';
  }
}

export interface TracingConfig {
  readonly service_name: string;
  readonly endpoint: string | undefined;
}

export interface AppConfig {
  readonly environment: 'development' | 'test' | 'production';
  readonly process: Readonly<{ shutdown_timeout_ms: number }>;
  readonly http: Readonly<{ host: string; port: number }>;
  readonly logging: Readonly<{ level: LevelWithSilent }>;
  readonly database: Readonly<DatabaseConfig>;
  readonly mcp: Readonly<{
    allow_loopback: boolean;
    discovery_timeout_ms: number;
    tool_timeout_ms: number;
  }>;
  readonly credential_encryption: Readonly<{ key: string; key_id: string }> | undefined;
  readonly tenant_mappings: Readonly<{ refresh_ms: number }>;
  readonly el_capitan: Readonly<{
    /** The engines that operators may connect tenants to over HTTP. */
    allowed_endpoints: readonly string[];
    /** The engine of a provisioning request that names none. It must be allowed like any other. */
    default_endpoint: string | undefined;
    /** Permits plain HTTP and AMQP to El Capitan's two names on the local Compose network. */
    allow_local_compose_transport: boolean;
  }>;
  readonly tracing: TracingConfig;
  readonly openai_api_key: string | undefined;
}

export class Config {
  static parse(env: NodeJS.ProcessEnv): AppConfig {
    for (const { names, guidance } of RETIRED_SETTINGS) {
      const present = names.filter((name) => env[name]?.trim());
      if (present.length > 0) {
        throw new InvalidConfigurationError(present, guidance);
      }
    }

    const values = this.decode(environment_schema, env);
    this.requireLocalDeployment(values);
    return {
      environment: values.NODE_ENV,
      openai_api_key: values.OPENAI_API_KEY,
      process: { shutdown_timeout_ms: values.SHUTDOWN_TIMEOUT_MS },
      http: { host: values.HOST, port: values.PORT },
      logging: { level: values.LOG_LEVEL },
      database: {
        url: values.DATABASE_URL,
        pool_max: values.DB_POOL_MAX,
        connect_timeout_ms: values.DB_CONNECT_TIMEOUT_MS,
        query_timeout_ms: values.DB_QUERY_TIMEOUT_MS,
      },
      mcp: {
        allow_loopback: values.NODE_ENV !== 'production' && values.MCP_ALLOW_LOOPBACK,
        discovery_timeout_ms: values.MCP_DISCOVERY_TIMEOUT_MS,
        tool_timeout_ms: values.MCP_TOOL_TIMEOUT_MS,
      },
      credential_encryption: values.CREDENTIAL_ENCRYPTION_KEY === undefined ? undefined : {
        key: values.CREDENTIAL_ENCRYPTION_KEY,
        key_id: values.CREDENTIAL_ENCRYPTION_KEY_ID,
      },
      tenant_mappings: { refresh_ms: values.TENANT_MAPPING_REFRESH_MS },
      el_capitan: {
        allowed_endpoints: values.EL_CAPITAN_ALLOWED_ENDPOINTS,
        default_endpoint: values.EL_CAPITAN_ENDPOINT,
        allow_local_compose_transport: values.ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT,
      },
      tracing: {
        service_name: values.OTEL_SERVICE_NAME,
        endpoint: values.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
      },
    };
  }

  /** Reads only this opt-in, for a command that needs no other setting. */
  static parseLocalComposeTransport(env: NodeJS.ProcessEnv): boolean {
    const values = this.decode(local_compose_schema, env);
    this.requireLocalDeployment(values);
    return values.ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT;
  }

  private static decode<Output>(schema: z.ZodType<Output>, env: NodeJS.ProcessEnv): Output {
    const result = schema.safeParse(env);
    if (!result.success) {
      const fields = new Set(result.error.issues.map((issue) => String(issue.path[0])));
      throw new InvalidConfigurationError(Array.from(fields));
    }
    return result.data;
  }

  // Refused instead of ignored, so that a production deployment cannot carry the setting unnoticed.
  private static requireLocalDeployment(values: z.output<typeof local_compose_schema>): void {
    if (values.NODE_ENV === 'production' && values.ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT) {
      throw new InvalidConfigurationError(
        ['ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT'],
        'It is for local Compose deployments and cannot be used with NODE_ENV=production',
      );
    }
  }
}
