import type { CleanupScope } from './cleanup.js';
import { setupControlPlane } from './control_plane.js';
import { EngineApi } from './engine_api.js';

/** An API whose operators may connect tenants to a fixture engine, which is also the default. */
export async function setupProvisioning(context: CleanupScope, config: NodeJS.ProcessEnv = {}) {
  const engine = await EngineApi.start(context);
  const plane = await setupControlPlane(context, {
    EL_CAPITAN_ALLOWED_ENDPOINTS: engine.endpoint, EL_CAPITAN_ENDPOINT: engine.endpoint, ...config,
  });

  /** Adds an engine tenant and returns the request that connects a new customer to it. */
  function createRequest(name: string) {
    const engine_tenant_id = `engine-${name.toLowerCase()}`;
    const api_key = `private-key-${name}`;
    const broker_url = `amqps://wfe-tenant-${engine_tenant_id}.a1:private-broker-${name}@broker.example/`;
    engine.brokerUrls.set(api_key, broker_url);
    engine.tenants.set(api_key, { id: engine_tenant_id, status: 'active' });
    return {
      name,
      el_capitan: {
        endpoint: engine.endpoint,
        api_key,
        concurrency_per_subscription: 1,
      },
    };
  }

  function provisionOverHttp(body: unknown, idempotency_key: string, status: number) {
    return plane.administer('/tenants', status, { body, headers: { 'Idempotency-Key': idempotency_key } });
  }

  return { ...plane, engine, createRequest, provisionOverHttp };
}
