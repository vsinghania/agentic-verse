import { AgentService } from '../agent/agent_service.js';
import { AgentRepository } from '../agent/repositories/agent_repository.js';
import { InstructionPolicyRepository } from '../instruction_policy/repositories/instruction_policy_repository.js';
import { McpEgressOriginRepository } from '../mcp_server/repositories/mcp_egress_origin_repository.js';
import { McpServerRepository } from '../mcp_server/repositories/mcp_server_repository.js';
import type { Database } from '../platform/database/database.js';
import { SubjectRepository } from '../subject/repositories/subject_repository.js';
import { SubjectService } from '../subject/subject_service.js';
import { TenantRepository } from '../tenant/repositories/tenant_repository.js';
import type { TenantLockInterface } from '../tenant/tenant_lock_interface.js';
import { TenantService } from '../tenant/tenant_service.js';
import { ToolRepository } from '../tool/repositories/tool_repository.js';
import { ToolService } from '../tool/tool_service.js';

/**
 * Assembles one set of control plane services over the process database. Consumers receive services. The exposed
 * repositories and the tenant lock serve only composition, where an operation needs them in its own transaction.
 */
export class ControlPlaneDependencies {
  readonly tenant_service: TenantService;
  readonly tenant_lock: TenantLockInterface;
  readonly tool_service: ToolService;
  readonly agent_service: AgentService;
  readonly subject_service: SubjectService;
  readonly instruction_policy_repository: InstructionPolicyRepository;
  readonly mcp_server_repository: McpServerRepository;
  readonly mcp_egress_origin_repository: McpEgressOriginRepository;

  constructor(database: Database) {
    const transactions = database.transactions;
    const tenant_repository = new TenantRepository(transactions, transactions);
    this.tenant_service = new TenantService(tenant_repository, transactions);
    this.tenant_lock = tenant_repository;

    const tool_repository = new ToolRepository(transactions, transactions);
    this.tool_service = new ToolService(tool_repository, this.tenant_lock, transactions);
    // Server and tool rows reconcile in one transaction, so the server repository writes the tool catalogue directly.
    this.mcp_server_repository = new McpServerRepository(transactions, transactions, tool_repository);
    this.mcp_egress_origin_repository = new McpEgressOriginRepository(transactions);

    this.instruction_policy_repository = new InstructionPolicyRepository(transactions);
    // Graph publication checks tool and policy references in its own transaction, under the tenant lock.
    this.agent_service = new AgentService(
      new AgentRepository(transactions),
      { tools: tool_repository, policies: this.instruction_policy_repository },
      this.tenant_lock,
      transactions,
    );
    this.subject_service = new SubjectService(new SubjectRepository(transactions));
  }
}
