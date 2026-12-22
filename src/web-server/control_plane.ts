import express from 'express';
import type { Router } from 'express';

import { AgentService } from '../agent/agent_service.js';
import { AgentRepository } from '../agent/repositories/agent_repository.js';
import { AgentController } from './agent/agent.controller.js';
import { CredentialService } from '../credential/credential_service.js';
import { CredentialRepository } from '../credential/repositories/credential_repository.js';
import { InstructionPolicyService } from '../instruction_policy/instruction_policy_service.js';
import { InstructionPolicyRepository } from '../instruction_policy/repositories/instruction_policy_repository.js';
import { McpDiscovery } from '../mcp_server/adapters/mcp_discovery.js';
import { McpServerService } from '../mcp_server/mcp_server_service.js';
import { McpServerRepository } from '../mcp_server/repositories/mcp_server_repository.js';
import { McpEgressPolicy } from '../platform/security/mcp_egress_policy.js';
import { ToolRepository } from '../tool/repositories/tool_repository.js';
import { ToolService } from '../tool/tool_service.js';
import { McpServerController } from './mcp_server/mcp_server.controller.js';
import { ToolController } from './tool/tool.controller.js';
import type { Config } from '../platform/config/config.js';
import { CredentialCipher } from '../platform/security/credential_cipher.js';
import { SubjectRepository } from '../subject/repositories/subject_repository.js';
import { SubjectService } from '../subject/subject_service.js';
import { CredentialController } from './credential/credential.controller.js';
import { InstructionPolicyController } from './instruction_policy/instruction_policy.controller.js';
import type { Database } from '../platform/database/database.js';
import { TenantRepository } from '../tenant/repositories/tenant_repository.js';
import { TenantService } from '../tenant/tenant_service.js';
import { TenantAuth } from './middlewares/tenant_auth.js';
import { TenantController } from './tenant/tenant.controller.js';

export class ControlPlane {
  static createRouter(database: Database, config: Config): Router {
    const tenants = new TenantService(new TenantRepository(database.db));
    const subjects = new SubjectService(new SubjectRepository(database.db));
    const encryption = config.credential_encryption;
    const cipher = encryption && new CredentialCipher(encryption.key, encryption.key_id);
    const credentials = new CredentialService(new CredentialRepository(database.db), subjects, cipher);
    const policies = new InstructionPolicyService(new InstructionPolicyRepository(database.db));
    const tools = new ToolService(new ToolRepository(database.db));
    const egress = new McpEgressPolicy(config.mcp.allowed_origins, config.mcp.allow_loopback);
    const discovery = new McpDiscovery(egress, config.mcp.timeout_ms);
    const mcp_servers = new McpServerService(new McpServerRepository(database.db), credentials, tools, egress, discovery);
    const auth = new TenantAuth(tenants);
    const agents = new AgentController(new AgentService(new AgentRepository(database.db)), auth);
    const router = express.Router();
    router.use((request, response, next) => auth.authenticate(request, response, next));
    router.use(express.json({ limit: '256kb' }));
    router.use('/api-keys', new TenantController(tenants, auth).createRouter());
    router.use('/credentials', new CredentialController(credentials, auth).createRouter());
    router.use('/instruction-policies', new InstructionPolicyController(policies, auth).createRouter());
    router.use('/mcp-servers', new McpServerController(mcp_servers, auth).createRouter());
    router.use('/tools', new ToolController(tools, auth).createRouter());
    router.use('/agents', agents.createRouter());
    router.use('/global-agents', agents.createGlobalRouter());
    return router;
  }
}
