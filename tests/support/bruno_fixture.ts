import { randomBytes } from 'node:crypto';

import { startBrunoMcp } from './bruno_mcp.js';
import { ReverseCleanup } from './cleanup.js';
import type { CleanupScope } from './cleanup.js';
import { LocalRunWorker } from './local_run_worker.js';
import { setupProvisioning } from './provisioning.js';
import { ScriptedModel } from './scripted_model.js';

export type BrunoEnvironment = Record<string, string>;

/**
 * A disposable API with every tenant and dependency that the Bruno scenarios need. It has its own database, never
 * contacts a model provider and never reads the credentials of a real deployment.
 */
export async function startBrunoFixture(context: CleanupScope) {
  const cleanup = new ReverseCleanup();
  context.after(() => cleanup.run());
  const mcp = await startBrunoMcp(cleanup);
  const plane = await setupProvisioning(cleanup, { MCP_ALLOW_LOOPBACK: 'true' });
  const { base_url, createRequest, database, engine, env, operators, provision, provisionOverHttp } = plane;
  LocalRunWorker.start(cleanup, database, env, engine, ScriptedModel.create().provider);

  const execution_tenant = await provisionOverHttp(createRequest('Execution'), 'bruno-execution-tenant', 201);
  const environment: BrunoEnvironment = {
    OPERATOR_API_KEY: (await operators.issueKey({ label: 'Bruno fixture' })).api_key,
    PLATFORM_API_KEY: (await provision('platform', 'Bruno platform')).api_key,
    EXECUTION_TENANT_API_KEY: execution_tenant.api_key.key,
    MCP_FIXTURE_ORIGIN: mcp.origin,
    MCP_SECRET: createSecret(),
    ROTATED_MCP_SECRET: createSecret(),
    TEST_MCP_SECRET: createSecret(),
    TEST_ROTATED_MCP_SECRET: createSecret(),
    BRUNO_ADMISSION_FIXTURE: 'true',
  };

  /** Customers without an El Capitan mapping. Their runs are admitted and never executed. */
  async function createCustomers(): Promise<BrunoEnvironment> {
    return {
      TENANT_API_KEY: (await provision('customer', 'Bruno interactive customer')).api_key,
      TEST_TENANT_API_KEY: (await provision('customer', 'Bruno test customer')).api_key,
      SECOND_TENANT_API_KEY: (await provision('customer', 'Bruno second customer')).api_key,
    };
  }

  /** An unconnected engine tenant. The engine retires its first API key once the replacement is presented. */
  function createEngineTenant(kind: 'test' | 'api' = 'test'): BrunoEnvironment {
    const { el_capitan } = createRequest(`bruno-${randomBytes(4).toString('hex')}`);
    const new_api_key = createSecret();
    const new_broker_url = el_capitan.broker_url.replace('private-broker', 'private-replacement');
    engine.brokerUrls.set(new_api_key, new_broker_url);
    engine.tenants.set(new_api_key, { id: el_capitan.tenant_id, status: 'active' });
    const previous = engine.onIdentity;
    engine.onIdentity = (request) => {
      if (request.headers.authorization === `Bearer ${new_api_key}`) {
        engine.tenants.delete(el_capitan.api_key);
        engine.brokerUrls.delete(el_capitan.api_key);
      }
      return previous(request);
    };
    if (kind === 'api') {
      return {
        FIXTURE_API_TENANT_ID: el_capitan.tenant_id,
        FIXTURE_API_ENDPOINT: el_capitan.endpoint,
        PROVISION_EL_CAPITAN_API_KEY: el_capitan.api_key,
        PROVISION_EL_CAPITAN_BROKER_URL: el_capitan.broker_url,
        ROTATE_EL_CAPITAN_API_KEY: new_api_key,
        ROTATE_EL_CAPITAN_BROKER_URL: new_broker_url,
      };
    }
    return {
      TEST_EL_CAPITAN_ENDPOINT: el_capitan.endpoint,
      TEST_EL_CAPITAN_TENANT_ID: el_capitan.tenant_id,
      TEST_EL_CAPITAN_API_KEY: el_capitan.api_key,
      TEST_EL_CAPITAN_BROKER_URL: el_capitan.broker_url,
      TEST_NEW_EL_CAPITAN_API_KEY: new_api_key,
      TEST_NEW_EL_CAPITAN_BROKER_URL: new_broker_url,
    };
  }

  return { base_url, environment, createCustomers, createEngineTenant };
}

function createSecret(): string {
  return `private-${randomBytes(16).toString('hex')}`;
}
