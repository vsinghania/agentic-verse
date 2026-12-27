import express from 'express';
import type { Router } from 'express';

import type { AgentController } from './agent/agent.controller.js';
import type { CredentialController } from './credential/credential.controller.js';
import type { InstructionPolicyController } from './instruction_policy/instruction_policy.controller.js';
import type { McpEgressOriginController } from './mcp_egress_origin/mcp_egress_origin.controller.js';
import type { McpServerController } from './mcp_server/mcp_server.controller.js';
import type { TenantAuth } from './middlewares/tenant_auth.js';
import type { SessionController } from './session/session.controller.js';
import type { RunController } from './run/run.controller.js';
import type { TenantController } from './tenant/tenant.controller.js';
import type { ToolController } from './tool/tool.controller.js';

interface Controllers {
  tenants: TenantController;
  credentials: CredentialController;
  policies: InstructionPolicyController;
  servers: McpServerController;
  tools: ToolController;
  origins: McpEgressOriginController;
  agents: AgentController;
  runs: RunController;
  sessions: SessionController;
}

export class ControlPlane {
  constructor(private readonly auth: TenantAuth, private readonly controllers: Controllers) {}

  registerRoutes(): Router {
    const { tenants, credentials, policies, servers, tools, origins, agents, runs, sessions } = this.controllers;
    const router = express.Router();
    router.use(this.auth.authenticate.bind(this.auth));
    router.use(express.json({ limit: '256kb' }));
    router.use('/api-keys', tenants.registerRoutes());
    router.use('/credentials', credentials.registerRoutes());
    router.use('/instruction-policies', policies.registerRoutes());
    router.use('/mcp-servers', servers.registerRoutes());
    router.use('/mcp-egress-origins', origins.registerRoutes());
    router.use('/tools', tools.registerRoutes());
    router.use('/agents', agents.registerRoutes());
    router.use('/global-agents', agents.registerGlobalRoutes());
    router.use('/sessions', sessions.registerRoutes());
    router.use('/runs', runs.registerRoutes());
    return router;
  }
}
