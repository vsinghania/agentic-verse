import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TestContext } from 'node:test';

import { ElCapitanClient } from 'el-capitan-sdk';
import type { RegisterTaskDefinitionRequest } from 'el-capitan-sdk';

import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import type { ElCapitanMapping } from '../../src/el_capitan/el_capitan.types.js';
import type { CleanupScope } from './cleanup.js';
import { createMapping } from './mappings.js';

type Reply = { status: number; body?: unknown };

export const DEFINITION_IDS = { v1: 'definition-v1', v2: 'definition-v2' } as const;
export const CONTENT_HASHES = { v1: 'a'.repeat(64), v2: 'b'.repeat(64) } as const;

interface EngineTenant {
  id: string;
  status: 'active' | 'suspended';
}

/** Serves the engine's public HTTP contract to the real SDK. Broker delivery belongs to the real transport suite. */
export class EngineApi {
  readonly lookups: string[] = [];
  readonly registrations: { worker_id: string; capabilities: unknown[] }[] = [];
  onLookup: (version: string) => Promise<Reply | undefined> | Reply | undefined = () => undefined;
  onRegister: () => Promise<Reply> | Reply = () => ({ status: 401 });
  /** Runs before each identity request. A returned reply replaces the usual one. */
  onIdentity: (request: IncomingMessage) => Promise<Reply | undefined> | Reply | undefined = () => undefined;
  /** Runs before each broker credential request. A returned reply replaces the usual one. */
  onBrokerCredentials: () => Promise<Reply | undefined> | Reply | undefined = () => undefined;
  /** Runs before each definition is stored. A returned reply replaces the usual one. */
  onDefinition: () => Promise<Reply | undefined> | Reply | undefined = () => undefined;
  /** The tenant that owns each API key. Every tenant has its own definition version IDs. */
  readonly tenants = new Map<string, EngineTenant>();
  /** The current broker URL of each API key that may read it. The worker transport accepts no other. */
  readonly brokerUrls = new Map<string, string>();
  private readonly definitions = new Map<string, unknown>();

  private constructor(readonly endpoint: string) {}

  static async start(context: CleanupScope): Promise<EngineApi> {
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

  /** Serves another origin too, such as a container name that does not resolve here. Returns the URLs requested there. */
  routeOrigin(context: TestContext, origin: string): string[] {
    const urls: string[] = [];
    const send = globalThis.fetch;
    context.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (typeof input !== 'string' || !input.startsWith(`${origin}/`)) {
        return send(input, init);
      }
      urls.push(input);
      return send(this.endpoint + input.slice(origin.length), init);
    });
    return urls;
  }

  get client(): ElCapitanClient {
    return ElCapitanClient.create({ endpoint: this.endpoint, api_key: 'fixture-key' });
  }

  createMapping(tenant_id: string, overrides: Partial<ElCapitanMapping> = {}): ElCapitanMapping {
    return createMapping(tenant_id, {
      definition_version_id: DEFINITION_IDS.v1,
      content_hash: CONTENT_HASHES.v1,
      credentials: { endpoint: this.endpoint, api_key: 'private-key-marker' },
      ...overrides,
    });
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
    const tenant = this.tenants.get(request.headers.authorization?.replace('Bearer ', '') ?? '');
    if (url === '/v1/tenants/me') {
      return await this.onIdentity(request) ?? (tenant ? { status: 200, body: tenant } : { status: 401 });
    }
    if (url === '/v1/tenants/me/broker-credentials') {
      return await this.onBrokerCredentials() ?? this.readBrokerCredentials(request, tenant);
    }
    if (url === '/v1/workers/register') {
      this.registrations.push(JSON.parse(await this.readBody(request)));
      return this.onRegister();
    }
    if (request.method === 'POST' && url === '/v1/task-definitions') {
      const definition = JSON.parse(await this.readBody(request));
      const reply = await this.onDefinition();
      return reply ?? this.saveDefinition(definition, String(request.headers['idempotency-key']), tenant);
    }
    const version = /\/versions\/(\d+)/.exec(url)?.[1] ?? '';
    this.lookups.push(version);
    return await this.onLookup(version) ?? { status: 200, body: this.definitions.get(`${tenant?.id ?? ''}:${version}`) };
  }

  private readBrokerCredentials(request: IncomingMessage, tenant: EngineTenant | undefined): Reply {
    if (!tenant) {
      return { status: 401 };
    }
    const url = this.brokerUrls.get(request.headers.authorization?.replace('Bearer ', '') ?? '');
    return url
      ? { status: 200, body: { tenant_id: tenant.id, broker_credentials: { url } } }
      : { status: 403, body: { error: { code: 'permission_denied', message: 'Fixture error' } } };
  }

  private saveDefinition(
    definition: Omit<RegisterTaskDefinitionRequest, 'idempotency_key'>,
    key: string,
    tenant: EngineTenant | undefined,
  ): Reply {
    const version = key.endsWith(':v2') ? 'v2' : 'v1';
    const stored = {
      ...definition,
      id: tenant ? `${tenant.id}-${version}` : DEFINITION_IDS[version],
      task_definition_id: 'definition',
      scope: 'tenant',
      version: Number(version.slice(1)),
      content_hash: CONTENT_HASHES[version],
      created_at: '2026-01-01T00:00:00Z',
    };
    this.definitions.set(`${tenant?.id ?? ''}:${version.slice(1)}`, stored);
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
