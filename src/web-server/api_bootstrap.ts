import { RunDependencies } from '../bootstrap/run_dependencies.js';
import { SessionController } from './session/session.controller.js';
import { RunController } from './run/run.controller.js';
import { RegistryDependencies } from '../bootstrap/registry_dependencies.js';
import { CredentialCipher } from '../credential/credential_cipher.js';
import { CredentialService } from '../credential/credential_service.js';
import { CredentialRepository } from '../credential/repositories/credential_repository.js';
import { InstructionPolicyService } from '../instruction_policy/instruction_policy_service.js';
import { McpDiscovery } from '../mcp_server/adapters/mcp_discovery.js';
import { McpEgressPolicy } from '../mcp_server/adapters/mcp_egress_policy.js';
import { McpEgressOriginService } from '../mcp_server/mcp_egress_origin_service.js';
import { McpServerService } from '../mcp_server/mcp_server_service.js';
import { McpServerRepository } from '../mcp_server/repositories/mcp_server_repository.js';
import type { AppConfig } from '../platform/config/config.js';
import type { Database } from '../platform/database/database.js';
import { TenantService } from '../tenant/tenant_service.js';
import { ToolService } from '../tool/tool_service.js';
import { AgentController } from './agent/agent.controller.js';
import { App } from './app.js';
import { ControlPlane } from './control_plane.js';
import { CredentialController } from './credential/credential.controller.js';
import { InstructionPolicyController } from './instruction_policy/instruction_policy.controller.js';
import { McpEgressOriginController } from './mcp_egress_origin/mcp_egress_origin.controller.js';
import { McpServerController } from './mcp_server/mcp_server.controller.js';
import { TenantAuth } from './middlewares/tenant_auth.js';
import { TenantController } from './tenant/tenant.controller.js';
import { ToolController } from './tool/tool.controller.js';

export class ApiBootstrap {
  constructor(private readonly database: Database, private readonly config: AppConfig) {}

  createApp() {
    const registry = new RegistryDependencies(this.database);
    const tenants = new TenantService(registry.tenants);
    const credentials = this.createCredentialService(registry);
    const { servers, tools, origins } = this.createMcpControllers(credentials, registry);
    const execution = new RunDependencies(this.database, registry);
    const plane = new ControlPlane(new TenantAuth(tenants), {
      tenants: new TenantController(tenants),
      credentials: new CredentialController(credentials),
      policies: new InstructionPolicyController(new InstructionPolicyService(registry.policies)),
      agents: new AgentController(registry.agents),
      runs: new RunController(execution.admission),
      sessions: new SessionController(execution.sessions, execution.admission),
      servers,
      tools,
      origins,
    });
    return App.create(this.database, plane.registerRoutes());
  }

  private createCredentialService(registry: RegistryDependencies): CredentialService {
    const encryption = this.config.credential_encryption;
    const cipher = encryption && new CredentialCipher(encryption.key, encryption.key_id);
    return new CredentialService(new CredentialRepository(this.database.transactions), registry.subjects, cipher);
  }

  private createMcpControllers(credentials: CredentialService, registry: RegistryDependencies) {
    const tools = new ToolService(registry.tools);
    const { allow_loopback, discovery_timeout_ms } = this.config.mcp;
    const egress = new McpEgressPolicy(registry.mcp_origins, allow_loopback);
    const discovery = new McpDiscovery(egress, discovery_timeout_ms);
    const origins = new McpEgressOriginService(registry.mcp_origins, egress);
    const transactions = this.database.transactions;
    const servers = new McpServerService(
      new McpServerRepository(transactions, transactions, registry.tools),
      credentials,
      tools,
      egress,
      discovery,
    );
    return {
      servers: new McpServerController(servers),
      tools: new ToolController(tools),
      origins: new McpEgressOriginController(origins),
    };
  }
}
