import { AgentService } from '../agent/agent_service.js';
import { AgentRepository } from '../agent/repositories/agent_repository.js';
import { CredentialCipher } from '../credential/credential_cipher.js';
import { CredentialService } from '../credential/credential_service.js';
import { CredentialRepository } from '../credential/repositories/credential_repository.js';
import { InstructionPolicyService } from '../instruction_policy/instruction_policy_service.js';
import { InstructionPolicyRepository } from '../instruction_policy/repositories/instruction_policy_repository.js';
import { McpDiscovery } from '../mcp_server/adapters/mcp_discovery.js';
import { McpEgressPolicy } from '../mcp_server/adapters/mcp_egress_policy.js';
import { McpServerService } from '../mcp_server/mcp_server_service.js';
import { McpServerRepository } from '../mcp_server/repositories/mcp_server_repository.js';
import type { ApiConfig } from '../platform/config/config.js';
import type { Database } from '../platform/database/database.js';
import { SubjectRepository } from '../subject/repositories/subject_repository.js';
import { SubjectService } from '../subject/subject_service.js';
import { TenantRepository } from '../tenant/repositories/tenant_repository.js';
import { TenantService } from '../tenant/tenant_service.js';
import { ToolRepository } from '../tool/repositories/tool_repository.js';
import { ToolService } from '../tool/tool_service.js';
import { AgentController } from './agent/agent.controller.js';
import { App } from './app.js';
import { ControlPlane } from './control_plane.js';
import { CredentialController } from './credential/credential.controller.js';
import { InstructionPolicyController } from './instruction_policy/instruction_policy.controller.js';
import { McpServerController } from './mcp_server/mcp_server.controller.js';
import { TenantAuth } from './middlewares/tenant_auth.js';
import { TenantController } from './tenant/tenant.controller.js';
import { ToolController } from './tool/tool.controller.js';

export class ApiBootstrap {
  constructor(private readonly database: Database, private readonly config: ApiConfig) {}

  createApp() {
    const tenants = new TenantService(new TenantRepository(this.database.db));
    const credentials = this.createCredentialService();
    const { servers, tools } = this.createMcpControllers(credentials);
    const plane = new ControlPlane(new TenantAuth(tenants), {
      tenants: new TenantController(tenants),
      credentials: new CredentialController(credentials),
      policies: new InstructionPolicyController(new InstructionPolicyService(new InstructionPolicyRepository(this.database.db))),
      agents: new AgentController(new AgentService(new AgentRepository(this.database.db))),
      servers,
      tools,
    });
    return App.create(this.database, plane.registerRoutes());
  }

  private createCredentialService(): CredentialService {
    const subjects = new SubjectService(new SubjectRepository(this.database.db));
    const encryption = this.config.credential_encryption;
    const cipher = encryption && new CredentialCipher(encryption.key, encryption.key_id);
    return new CredentialService(new CredentialRepository(this.database.db), subjects, cipher);
  }

  private createMcpControllers(credentials: CredentialService) {
    const tools = new ToolService(new ToolRepository(this.database.db));
    const { allowed_origins, allow_loopback, timeout_ms } = this.config.mcp;
    const egress = new McpEgressPolicy(allowed_origins, allow_loopback);
    const discovery = new McpDiscovery(egress, timeout_ms);
    const servers = new McpServerService(new McpServerRepository(this.database.db), credentials, tools, egress, discovery);
    return { servers: new McpServerController(servers), tools: new ToolController(tools) };
  }
}
