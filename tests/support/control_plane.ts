import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';

import { Config } from '../../src/platform/config/config.js';
import { Database } from '../../src/platform/database/database.js';
import { Logging } from '../../src/platform/logging/logger.js';
import { TenantRepository } from '../../src/tenant/repositories/tenant_repository.js';
import { TenantService } from '../../src/tenant/tenant_service.js';
import { launchApi } from './api_process.js';
import { createTestDatabase, migrate } from './postgres.js';

const execFileAsync = promisify(execFile);

export async function setupControlPlane(context: TestContext, config: NodeJS.ProcessEnv = {}) {
  const database_url = await createTestDatabase(context);
  await migrate(database_url);
  const env = {
    DATABASE_URL: database_url,
    CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
    ...config,
  };
  const database = Database.create(Config.parse(env).database, Logging.createLogger('silent'));
  context.after(() => database.close());
  const tenants = new TenantService(new TenantRepository(database.db));
  const api = launchApi(context, env);
  const port = await api.waitForListening();

  async function provision(kind: 'customer' | 'platform', name: string) {
    const tenant = await tenants.provisionTenant(name, kind);
    return { ...tenant, context: await tenants.authenticate(`Bearer ${tenant.api_key}`) };
  }

  async function provisionFromCli(kind: 'customer' | 'platform', name: string) {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['--import', 'tsx', 'scripts/provision_tenant.ts', kind, name], {
      env: { DATABASE_URL: database_url, NODE_ENV: 'test', PATH: process.env.PATH },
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
    const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
    const body = await response.json();
    assert.equal(response.status, status, `${init.method} ${path} (${body.error?.code ?? 'resource'})`);
    return body;
  }

  return { database, env, api, provision, provisionFromCli, request };
}
