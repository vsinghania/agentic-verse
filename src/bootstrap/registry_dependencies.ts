import { AgentService } from '../agent/agent_service.js';
import { AgentRepository } from '../agent/repositories/agent_repository.js';
import { InstructionPolicyRepository } from '../instruction_policy/repositories/instruction_policy_repository.js';
import { McpEgressOriginRepository } from '../mcp_server/repositories/mcp_egress_origin_repository.js';
import type { Database } from '../platform/database/database.js';
import { SubjectRepository } from '../subject/repositories/subject_repository.js';
import { SubjectService } from '../subject/subject_service.js';
import { TenantRepository } from '../tenant/repositories/tenant_repository.js';
import { ToolRepository } from '../tool/repositories/tool_repository.js';

export class RegistryDependencies {
  readonly tenants: TenantRepository;
  readonly tools: ToolRepository;
  readonly mcp_origins: McpEgressOriginRepository;
  readonly policies: InstructionPolicyRepository;
  readonly agents: AgentService;
  readonly subjects: SubjectService;

  constructor(database: Database) {
    const transactions = database.transactions;
    this.tenants = new TenantRepository(transactions, transactions);
    this.tools = new ToolRepository(transactions, transactions);
    this.mcp_origins = new McpEgressOriginRepository(transactions);
    this.policies = new InstructionPolicyRepository(transactions);
    this.agents = new AgentService(
      new AgentRepository(transactions),
      { tools: this.tools, policies: this.policies },
      this.tenants,
      transactions,
    );
    this.subjects = new SubjectService(new SubjectRepository(transactions));
  }
}
