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
  MCP_DISCOVERY_TIMEOUT_MS: integerSetting(100, 10_000).prefault('5000'),
  DB_POOL_MAX: integerSetting(1, 50).prefault('5'),
  DB_CONNECT_TIMEOUT_MS: integerSetting(1, 10_000).prefault('1000'),
  DB_QUERY_TIMEOUT_MS: integerSetting(1, 10_000).prefault('1000'),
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

export class Config {
  private constructor(
    readonly environment: 'development' | 'test' | 'production',
    readonly host: string,
    readonly port: number,
    readonly log_level: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent',
    readonly shutdown_timeout_ms: number,
    readonly database: DatabaseConfig,
    readonly mcp: { allowed_origins: string[]; allow_loopback: boolean; timeout_ms: number },
    readonly credential_encryption: { key: string; key_id: string } | undefined,
  ) {}

  static parse(env: NodeJS.ProcessEnv): Config {
    const result = environment_schema.safeParse(env);
    if (!result.success) {
      const fields = result.error.issues.map((issue) => issue.path.join('.'));
      throw new InvalidConfigurationError(fields);
    }

    const values = result.data;
    return new Config(
      values.NODE_ENV,
      values.HOST,
      values.PORT,
      values.LOG_LEVEL,
      values.SHUTDOWN_TIMEOUT_MS,
      {
        url: values.DATABASE_URL,
        pool_max: values.DB_POOL_MAX,
        connect_timeout_ms: values.DB_CONNECT_TIMEOUT_MS,
        query_timeout_ms: values.DB_QUERY_TIMEOUT_MS,
      },
      {
        allowed_origins: values.MCP_ALLOWED_ORIGINS,
        allow_loopback: values.NODE_ENV !== 'production' && values.MCP_ALLOW_LOOPBACK,
        timeout_ms: values.MCP_DISCOVERY_TIMEOUT_MS,
      },
      values.CREDENTIAL_ENCRYPTION_KEY === undefined ? undefined : {
        key: values.CREDENTIAL_ENCRYPTION_KEY,
        key_id: values.CREDENTIAL_ENCRYPTION_KEY_ID,
      },
    );
  }
}
