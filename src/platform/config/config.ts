import type { LevelWithSilent } from 'pino';
import { z } from 'zod';

const integerSetting = (minimum: number, maximum: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(minimum).max(maximum));

const environment_schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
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
  MCP_ALLOWED_ORIGINS: z.string().default('').transform((value) =>
    value.split(',').map((origin) => origin.trim()).filter(Boolean)
  ).pipe(z.array(z.string().max(512).refine((origin) => {
    const url = URL.parse(origin);
    return url !== null && url.origin === origin && (url.protocol === 'https:' || url.protocol === 'http:');
  })).max(32)),
  MCP_ALLOW_LOOPBACK: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  OPENAI_API_KEY: z.string().min(1).max(512).regex(/^[!-~]+$/).optional(),
  MCP_IDEMPOTENT_TOOL_IDS: z.string().default('').transform((value) => value.split(',').filter(Boolean))
    .pipe(z.array(z.uuid()).max(64)),
  MCP_TOOL_TIMEOUT_MS: integerSetting(100, 60_000).prefault('10000'),
  MCP_DISCOVERY_TIMEOUT_MS: integerSetting(100, 10_000).prefault('5000'),
  DB_POOL_MAX: integerSetting(1, 50).prefault('5'),
  DB_CONNECT_TIMEOUT_MS: integerSetting(1, 10_000).prefault('1000'),
  DB_QUERY_TIMEOUT_MS: integerSetting(1, 10_000).prefault('1000'),
  OTEL_SERVICE_NAME: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/).default('agenticverse'),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.string().max(2048).refine((value) => {
    const url = URL.parse(value);
    return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username && !url.password && !url.search && !url.hash;
  }).optional(),
  SHUTDOWN_TIMEOUT_MS: integerSetting(1, 60_000).prefault('10000'),
});

export interface DatabaseConfig {
  url: string;
  pool_max: number;
  connect_timeout_ms: number;
  query_timeout_ms: number;
}

export class InvalidConfigurationError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`Invalid environment settings: ${fields.join(', ')}`);
    this.name = 'InvalidConfigurationError';
  }
}

export interface TracingConfig {
  readonly service_name: string;
  readonly endpoint: string | undefined;
}

export interface ApiConfig {
  readonly environment: 'development' | 'test' | 'production';
  readonly http: Readonly<{ host: string; port: number; shutdown_timeout_ms: number }>;
  readonly logging: Readonly<{ level: LevelWithSilent }>;
  readonly database: Readonly<DatabaseConfig>;
  readonly mcp: Readonly<{ allowed_origins: readonly string[]; allow_loopback: boolean; timeout_ms: number }>;
  readonly credential_encryption: Readonly<{ key: string; key_id: string }> | undefined;
  readonly tracing: TracingConfig;
  readonly openai_api_key: string | undefined;
  readonly tool_timeout_ms: number;
  readonly idempotent_tool_ids: readonly string[];
}

export class Config {
  static parse(env: NodeJS.ProcessEnv): ApiConfig {
    const result = environment_schema.safeParse(env);
    if (!result.success) {
      const fields = result.error.issues.map((issue) => issue.path.join('.'));
      throw new InvalidConfigurationError(fields);
    }

    const values = result.data;
    return {
      environment: values.NODE_ENV,
      openai_api_key: values.OPENAI_API_KEY,
      tool_timeout_ms: values.MCP_TOOL_TIMEOUT_MS,
      idempotent_tool_ids: values.MCP_IDEMPOTENT_TOOL_IDS,
      http: {
        host: values.HOST,
        port: values.PORT,
        shutdown_timeout_ms: values.SHUTDOWN_TIMEOUT_MS,
      },
      logging: { level: values.LOG_LEVEL },
      database: {
        url: values.DATABASE_URL,
        pool_max: values.DB_POOL_MAX,
        connect_timeout_ms: values.DB_CONNECT_TIMEOUT_MS,
        query_timeout_ms: values.DB_QUERY_TIMEOUT_MS,
      },
      mcp: {
        allowed_origins: values.MCP_ALLOWED_ORIGINS,
        allow_loopback: values.NODE_ENV !== 'production' && values.MCP_ALLOW_LOOPBACK,
        timeout_ms: values.MCP_DISCOVERY_TIMEOUT_MS,
      },
      credential_encryption: values.CREDENTIAL_ENCRYPTION_KEY === undefined ? undefined : {
        key: values.CREDENTIAL_ENCRYPTION_KEY,
        key_id: values.CREDENTIAL_ENCRYPTION_KEY_ID,
      },
      tracing: {
        service_name: values.OTEL_SERVICE_NAME,
        endpoint: values.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
      },
    };
  }
}
