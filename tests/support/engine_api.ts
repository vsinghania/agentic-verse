import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TestContext } from 'node:test';

import { WorkflowClient } from 'el-capitan-sdk';
import type { RegisterTaskDefinitionRequest } from 'el-capitan-sdk';

import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import type { TenantMapping } from '../../src/el_capitan/el_capitan.types.js';

type Reply = { status: number; body?: unknown };

export const DEFINITION_IDS = { v1: 'definition-v1', v2: 'definition-v2' } as const;
export const CONTENT_HASHES = { v1: 'a'.repeat(64), v2: 'b'.repeat(64) } as const;

/** Serves the engine's public HTTP contract to the real SDK. Broker delivery belongs to the real transport suite. */
export class EngineApi {
  readonly lookups: string[] = [];
  readonly registrations: { worker_id: string; capabilities: unknown[] }[] = [];
  onLookup: (version: string) => Promise<Reply | undefined> | Reply | undefined = () => undefined;
  onRegister: () => Promise<Reply> | Reply = () => ({ status: 401 });
  private readonly definitions = new Map<string, unknown>();

  private constructor(readonly endpoint: string) {}

  static async start(context: TestContext): Promise<EngineApi> {
    let api: EngineApi | undefined;
    const server = createServer((request, response) => {
      void api?.handle(request, response).catch(() => response.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    context.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const address = server.address();
    if (!address || typeof address !== 'object') {
      throw new Error('Engine fixture did not listen');
    }
    api = new EngineApi(`http://127.0.0.1:${address.port}`);
    await api.registerDefinitions();
    return api;
  }

  get client(): WorkflowClient {
    return WorkflowClient.create({ endpoint: this.endpoint, api_key: 'fixture-key' });
  }

  createMapping(tenant_id: string, overrides: Partial<TenantMapping> = {}): TenantMapping {
    return {
      tenant_id,
      el_capitan_tenant_id: 'engine-tenant',
      definition_version_id: DEFINITION_IDS.v1,
      content_hash: CONTENT_HASHES.v1,
      credentials: { endpoint: this.endpoint, api_key: 'private-key-marker' },
      broker_url: 'amqp://worker:private-broker-marker@127.0.0.1:1/',
      concurrency: 1,
      ...overrides,
    };
  }

  // Provisioning captures the exact contract production registers, so the fixture cannot drift from it.
  private async registerDefinitions(): Promise<void> {
    await AgentRunTaskDefinition.provision(this.client.task_definitions, 1n);
    await AgentRunTaskDefinition.provision(this.client.task_definitions, 2n);
    this.lookups.length = 0;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { status, body } = await this.route(request);
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body ?? { error: { code: 'fixture_error', message: 'Fixture error' } }));
  }

  private async route(request: IncomingMessage): Promise<Reply> {
    const url = request.url ?? '';
    if (url === '/v1/workers/register') {
      this.registrations.push(JSON.parse(await this.readBody(request)));
      return this.onRegister();
    }
    if (request.method === 'POST' && url === '/v1/task-definitions') {
      return this.saveDefinition(JSON.parse(await this.readBody(request)), String(request.headers['idempotency-key']));
    }
    const version = /\/versions\/(\d+)/.exec(url)?.[1] ?? '';
    this.lookups.push(version);
    return await this.onLookup(version) ?? { status: 200, body: this.definitions.get(version) };
  }

  private saveDefinition(definition: Omit<RegisterTaskDefinitionRequest, 'idempotency_key'>, key: string): Reply {
    const version = key.endsWith(':v2') ? 'v2' : 'v1';
    const stored = {
      ...definition,
      id: DEFINITION_IDS[version],
      task_definition_id: 'definition',
      scope: 'tenant',
      version: Number(version.slice(1)),
      content_hash: CONTENT_HASHES[version],
      created_at: '2026-01-01T00:00:00Z',
    };
    this.definitions.set(version.slice(1), stored);
    return { status: 201, body: stored };
  }

  private async readBody(request: IncomingMessage): Promise<string> {
    let body = '';
    for await (const chunk of request.setEncoding('utf8')) {
      body += chunk;
    }
    return body;
  }
}
