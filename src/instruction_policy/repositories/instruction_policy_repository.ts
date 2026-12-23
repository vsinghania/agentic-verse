import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';

import type { PageQuery } from '../../lib/pagination.js';
import type { InstructionPolicyInput, InstructionPolicyPatch } from '../instruction_policy.types.js';
import { instruction_policies } from './instruction_policy.schema.js';
import type { InstructionPolicyRepositoryInterface } from './instruction_policy_repository_interface.js';

export class InstructionPolicyRepository implements InstructionPolicyRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async findEnabledText(tenant_id: string, ids: string[]) {
    return this.connections.getConnection().select({ id: instruction_policies.id, instructions: instruction_policies.instructions })
      .from(instruction_policies).where(and(
        eq(instruction_policies.tenant_id, tenant_id),
        eq(instruction_policies.enabled, true),
        inArray(instruction_policies.id, ids),
      ));
  }

  async createPolicy(tenant_id: string, input: InstructionPolicyInput) {
    const [policy] = await this.connections.getConnection().insert(instruction_policies).values({ ...input, tenant_id }).returning();
    if (!policy) {
      throw new Error('Instruction policy creation returned no row');
    }
    return policy;
  }

  async listPolicies(tenant_id: string, page: PageQuery) {
    return this.connections.getConnection().select().from(instruction_policies).where(and(
      eq(instruction_policies.tenant_id, tenant_id),
      page.after ? gt(instruction_policies.id, page.after) : undefined,
    )).orderBy(instruction_policies.id).limit(page.limit + 1);
  }

  async findPolicy(tenant_id: string, id: string) {
    const [policy] = await this.connections.getConnection().select().from(instruction_policies).where(and(
      eq(instruction_policies.tenant_id, tenant_id),
      eq(instruction_policies.id, id),
    ));
    return policy;
  }

  async updatePolicy(tenant_id: string, id: string, input: InstructionPolicyPatch) {
    const [policy] = await this.connections.getConnection().update(instruction_policies).set({ ...input, updated_at: sql`now()` })
      .where(and(eq(instruction_policies.tenant_id, tenant_id), eq(instruction_policies.id, id))).returning();
    return policy;
  }
}
