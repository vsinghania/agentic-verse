import express from 'express';

import { ControlPlaneDependencies } from '../bootstrap/control_plane_dependencies.js';
import { MappingDependencies } from '../bootstrap/mapping_dependencies.js';
import { OperatorDependencies } from '../bootstrap/operator_dependencies.js';
import { RunDependencies } from '../bootstrap/run_dependencies.js';
import { CredentialCipher } from '../credential/credential_cipher.js';
import { CredentialService } from '../credential/credential_service.js';
import { CredentialRepository } from '../credential/repositories/credential_repository.js';
import { InstructionPolicyService } from '../instruction_policy/instruction_policy_service.js';
import { McpDiscovery } from '../mcp_server/adapters/mcp_discovery.js';
import { McpEgressPolicy } from '../mcp_server/adapters/mcp_egress_policy.js';
import { McpEgressOriginService } from '../mcp_server/mcp_egress_origin_service.js';
import { McpServerService } from '../mcp_server/mcp_server_service.js';
import type { AppConfig } from '../platform/config/config.js';
import type { Database } from '../platform/database/database.js';
import { TenantProvisioningRepository } from '../tenant_provisioning/repositories/tenant_provisioning_repository.js';
import { TenantProvisioningService } from '../tenant_provisioning/tenant_provisioning_service.js';
import { ElCapitanMappingController } from './admin/el_capitan_mapping.controller.js';
import { McpEgressOriginController } from './admin/mcp_egress_origin.controller.js';
import { TenantAdminController } from './admin/tenant_admin.controller.js';
import { AdminPlane } from './admin_plane.js';
import { AgentController } from './agent/agent.controller.js';
import { App } from './app.js';
import { ControlPlane } from './control_plane.js';
import { CredentialController } from './credential/credential.controller.js';
import { InstructionPolicyController } from './instruction_policy/instruction_policy.controller.js';
import { McpServerController } from './mcp_server/mcp_server.controller.js';
import { OperatorAuth } from './middlewares/operator_auth.js';
import { TenantAuth } from './middlewares/tenant_auth.js';
import { RunController } from './run/run.controller.js';
import { SessionController } from './session/session.controller.js';
import { TenantController } from './tenant/tenant.controller.js';
import { ToolController } from './tool/tool.controller.js';

export class ApiBootstrap {
  constructor(private readonly database: Database, private readonly app_config: AppConfig) {}

  createApp() {
    const control_plane_dependencies = new ControlPlaneDependencies(this.database);
    const credentials = this.createCredentialService(control_plane_dependencies);
    const { servers, tools, origins } = this.createMcpControllers(credentials, control_plane_dependencies);
    const run_dependencies = new RunDependencies(this.database, control_plane_dependencies);
    const plane = new ControlPlane(new TenantAuth(control_plane_dependencies.tenant_service), {
      tenants: new TenantController(control_plane_dependencies.tenant_service),
      credentials: new CredentialController(credentials),
      policies: new InstructionPolicyController(
        new InstructionPolicyService(
          control_plane_dependencies.instruction_policy_repository,
          control_plane_dependencies.tenant_lock,
          this.database.transactions,
        ),
      ),
      agents: new AgentController(control_plane_dependencies.agent_service),
      runs: new RunController(run_dependencies.run_service),
      sessions: new SessionController(run_dependencies.session_service, run_dependencies.run_service),
      servers,
      tools,
    });
    const admin_plane = this.createAdminPlane(control_plane_dependencies, origins);

    const api = express.Router();
    // Mounted first. The tenant plane authenticates every other path.
    api.use('/admin', admin_plane.registerRoutes());
    api.use(plane.registerRoutes());
    return App.create(this.database, api);
  }

  private createAdminPlane(
    control_plane_dependencies: ControlPlaneDependencies,
    origins: McpEgressOriginController,
  ): AdminPlane {
    const { tenant_service } = control_plane_dependencies;
    const { mapping_service, el_capitan_provisioning_service } = new MappingDependencies(
      this.database,
      this.app_config,
      tenant_service,
    );
    const tenant_provisioning_service = new TenantProvisioningService(
      this.database.transactions,
      new TenantProvisioningRepository(this.database.transactions),
      tenant_service,
      el_capitan_provisioning_service,
      mapping_service,
      this.createCipher(),
    );
    return new AdminPlane(new OperatorAuth(new OperatorDependencies(this.database).operator_service), {
      tenants: new TenantAdminController(tenant_provisioning_service, tenant_service),
      mappings: new ElCapitanMappingController(mapping_service),
      origins,
    });
  }

  private createCipher(): CredentialCipher | undefined {
    const encryption = this.app_config.credential_encryption;
    return encryption && new CredentialCipher(encryption.key, encryption.key_id);
  }

  private createCredentialService(control_plane_dependencies: ControlPlaneDependencies): CredentialService {
    return new CredentialService(
      new CredentialRepository(this.database.transactions),
      control_plane_dependencies.subject_service,
      this.createCipher(),
      control_plane_dependencies.tenant_lock,
      this.database.transactions,
    );
  }

  private createMcpControllers(credentials: CredentialService, control_plane_dependencies: ControlPlaneDependencies) {
    const { allow_loopback, discovery_timeout_ms } = this.app_config.mcp;
    const egress = new McpEgressPolicy(control_plane_dependencies.mcp_egress_origin_repository, allow_loopback);
    const discovery = new McpDiscovery(egress, discovery_timeout_ms);
    const origins = new McpEgressOriginService(control_plane_dependencies.mcp_egress_origin_repository, egress);
    const servers = new McpServerService(
      control_plane_dependencies.mcp_server_repository,
      credentials,
      control_plane_dependencies.tool_service,
      egress,
      discovery,
      control_plane_dependencies.tenant_lock,
      this.database.transactions,
    );
    return {
      servers: new McpServerController(servers),
      tools: new ToolController(control_plane_dependencies.tool_service),
      origins: new McpEgressOriginController(origins),
    };
  }
}
