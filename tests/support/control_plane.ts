import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { devNull } from 'node:os';
import { promisify } from 'node:util';

import { OperatorDependencies } from '../../src/bootstrap/operator_dependencies.js';
import { Config } from '../../src/platform/config/config.js';
import { Database } from '../../src/platform/database/database.js';
import { Logging } from '../../src/platform/logging/logger.js';
import { TenantRepository } from '../../src/tenant/repositories/tenant_repository.js';
import { TenantService } from '../../src/tenant/tenant_service.js';
import { ApiBootstrap } from '../../src/web-server/api_bootstrap.js';
import type { CleanupScope } from './cleanup.js';
import { listenOnLoopback } from './http_listener.js';
import { createTestDatabase, migrate } from './postgres.js';

const execFileAsync = promisify(execFile);

export async function setupControlPlane(context: CleanupScope, config: NodeJS.ProcessEnv = {}) {
  const database_url = await createTestDatabase(context);
  await migrate(database_url);
  const env = {
    NODE_ENV: 'test',
    DATABASE_URL: database_url,
    CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
    ...config,
  };
  const lines: string[] = [];
  Logging.configure('info', { write: (line) => lines.push(line) });
  const settings = Config.parse(env);
  const database = Database.create(settings.database);
  context.after(() => database.close());
  const tenants = new TenantService(
    new TenantRepository(database.transactions, database.transactions),
    database.transactions,
  );
  const base_url = await listenOnLoopback(context, new ApiBootstrap(database, settings).createApp());

  async function provision(kind: 'customer' | 'platform', name: string) {
    const tenant = await tenants.provisionTenant(name, kind);
    return { ...tenant, context: await tenants.authenticate(`Bearer ${tenant.api_key}`) };
  }

  async function provisionFromCli(kind: 'customer' | 'platform', name: string) {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['--import', 'tsx', 'scripts/provision_tenant.ts', kind, name], {
      env: { DATABASE_URL: database_url, NODE_ENV: 'test', PATH: process.env.PATH, DOTENV_PATH: devNull },
      timeout: 5000,
    });
    assert.equal(stderr, '');
    assert.equal(stdout.trim().split('\n').length, 1);
    return JSON.parse(stdout);
  }

  async function request(
    path: string,
    status: number,
    options: { api_key?: string; authorization?: string; method?: string; body?: unknown; headers?: HeadersInit } = {},
  ) {
    const headers = new Headers(options.headers);
    if (options.api_key) {
      headers.set('Authorization', `Bearer ${options.api_key}`);
    }
    if (options.authorization !== undefined) {
      headers.set('Authorization', options.authorization);
    }
    const init: RequestInit = {
      headers,
      signal: AbortSignal.timeout(8000),
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    };
    if (options.body !== undefined) {
      headers.set('Content-Type', 'application/json');
      init.body = JSON.stringify(options.body);
    }
    const response = await fetch(base_url + path, init);
    const body = await response.json();
    assert.equal(response.status, status, `${init.method} ${path} (${body.error?.code ?? 'resource'})`);
    return body;
  }

  const { operator_service: operators } = new OperatorDependencies(database);
  let operator: ReturnType<typeof operators.issueKey> | undefined;

  /** Sends a request to the admin API as one shared test operator. */
  async function administer(path: string, status: number, options: Parameters<typeof request>[2] = {}) {
    operator ??= operators.issueKey({ label: 'Test operator' });
    return request(`/v1/admin${path}`, status, { api_key: (await operator).api_key, ...options });
  }

  async function approveOrigin(origin: string) {
    return administer('/mcp-egress-origins', 201, { body: { origin } });
  }

  return {
    database, env, base_url, tenants, operators, administer, approveOrigin, output: () => lines.join(''),
    provision, provisionFromCli, request,
  };
}
