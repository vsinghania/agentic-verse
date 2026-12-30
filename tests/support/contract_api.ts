import express from 'express';
import type { Express, Router } from 'express';

import { UnauthenticatedError } from '../../src/lib/app_error.js';
import { ElCapitanMappingController } from '../../src/web-server/admin/el_capitan_mapping.controller.js';
import { McpEgressOriginController } from '../../src/web-server/admin/mcp_egress_origin.controller.js';
import { TenantAdminController } from '../../src/web-server/admin/tenant_admin.controller.js';
import { AdminPlane } from '../../src/web-server/admin_plane.js';
import { AgentController } from '../../src/web-server/agent/agent.controller.js';
import { App } from '../../src/web-server/app.js';
import { ControlPlane } from '../../src/web-server/control_plane.js';
import { CredentialController } from '../../src/web-server/credential/credential.controller.js';
import { InstructionPolicyController } from '../../src/web-server/instruction_policy/instruction_policy.controller.js';
import { McpServerController } from '../../src/web-server/mcp_server/mcp_server.controller.js';
import { OperatorAuth } from '../../src/web-server/middlewares/operator_auth.js';
import { TenantAuth } from '../../src/web-server/middlewares/tenant_auth.js';
import { RunController } from '../../src/web-server/run/run.controller.js';
import { SessionController } from '../../src/web-server/session/session.controller.js';
import { TenantController } from '../../src/web-server/tenant/tenant.controller.js';
import { ToolController } from '../../src/web-server/tool/tool.controller.js';

const SAMPLE_ID = '01900000-0000-7000-8000-000000000001';

/**
 * The real routes, schemas, authentication middleware and error mapping, with services that accept every valid request.
 * It answers whether a request matches the HTTP contract, without a database.
 */
export class ContractApi {
  static readonly TENANT_KEY = 'tenant-key';
  static readonly OPERATOR_KEY = 'operator-key';
  /** Every registered operation, such as `GET /v1/runs/:id`. */
  readonly operations: string[] = [];
  readonly app: Express;
  /** Whether an idempotent submission is new. */
  is_created = true;

  constructor() {
    const mounts = new Map<unknown, string>();
    const original = express.Router.prototype.use;
    // Express does not keep the path of a mounted router, so it is recorded while the application is composed.
    express.Router.prototype.use = function (this: unknown, ...args: unknown[]) {
      const [path, router] = typeof args[0] === 'string' ? args : ['', args[0]];
      mounts.set(router, String(path));
      return Reflect.apply(original, this, args);
    };
    try {
      this.app = this.createApp();
    } finally {
      express.Router.prototype.use = original;
    }
    this.collectOperations(this.app.router, '', mounts);
  }

  private createApp(): Express {
    const service = this.createService();
    const admin_plane = new AdminPlane(new OperatorAuth({
      authenticate: async (authorization) => {
        this.requireKey(authorization, ContractApi.OPERATOR_KEY);
        return { key_id: SAMPLE_ID };
      },
    }), {
      tenants: new TenantAdminController(service, service),
      mappings: new ElCapitanMappingController(service),
      origins: new McpEgressOriginController(service),
    });
    const control_plane = new ControlPlane(new TenantAuth({
      authenticate: async (authorization) => {
        this.requireKey(authorization, ContractApi.TENANT_KEY);
        return { tenant_id: SAMPLE_ID, kind: 'customer', key_id: SAMPLE_ID };
      },
    }), {
      tenants: new TenantController(service),
      credentials: new CredentialController(service),
      policies: new InstructionPolicyController(service),
      servers: new McpServerController(service),
      tools: new ToolController(service),
      agents: new AgentController(service),
      runs: new RunController(service),
      sessions: new SessionController(service, service),
    });
    const api = express.Router();
    api.use('/admin', admin_plane.registerRoutes());
    api.use(control_plane.registerRoutes());
    return App.create({ checkReadiness: async () => true }, api);
  }

  /** Every method resolves to one record with the fields that controllers read. `any` lets it stand in for each service. */
  private createService(): any {
    return new Proxy({}, {
      get: () => async () => ({
        id: SAMPLE_ID, created: this.is_created, run: {}, result: {}, items: [], next_cursor: null, events: [], terminal: true,
      }),
    });
  }

  private requireKey(authorization: string | undefined, key: string): void {
    if (authorization !== `Bearer ${key}`) {
      throw new UnauthenticatedError();
    }
  }

  private collectOperations(router: Router, prefix: string, mounts: Map<unknown, string>): void {
    for (const { route, handle } of router.stack) {
      if (route) {
        const path = (prefix + route.path).replaceAll('//', '/').replace(/\/$/, '');
        this.operations.push(...route.stack.map(({ method }) => `${method.toUpperCase()} ${path}`));
      } else if (this.isRouter(handle)) {
        this.collectOperations(handle, prefix + (mounts.get(handle) ?? ''), mounts);
      }
    }
  }

  private isRouter(handle: unknown): handle is Router {
    return typeof handle === 'function' && 'stack' in handle;
  }
}
