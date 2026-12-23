import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import type { InstructionPolicyInput, InstructionPolicyPatch } from '../../instruction_policy/instruction_policy.types.js';
import type { InstructionPolicyServiceInterface } from '../../instruction_policy/instruction_policy_service_interface.js';
import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../page.schemas.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';


const instruction_policy_fields = {
  name: z.string().trim().min(1).max(120),
  instructions: z.string().trim().min(1).max(16_384),
  enabled: z.boolean(),
};

const instruction_policy_input = z.strictObject({
  ...instruction_policy_fields,
  enabled: instruction_policy_fields.enabled.default(true),
}) satisfies z.ZodType<InstructionPolicyInput>;

const instruction_policy_patch = z.strictObject(instruction_policy_fields).partial().refine(
  (value) => value.name !== undefined || value.instructions !== undefined || value.enabled !== undefined,
) satisfies z.ZodType<InstructionPolicyPatch>;

export class InstructionPolicyController {
  constructor(private readonly policies: InstructionPolicyServiceInterface) {}

  registerRoutes(): Router {
    const router = Router();
    router.post('/', this.createPolicy.bind(this));
    router.get('/', this.listPolicies.bind(this));
    router.get('/:id', this.getPolicy.bind(this));
    router.patch('/:id', this.updatePolicy.bind(this));
    return router;
  }

  @validateRequest({ body: instruction_policy_input })
  private async createPolicy(
    _request: Request,
    response: TenantResponse<{ body: z.output<typeof instruction_policy_input> }>,
  ): Promise<void> {
    response.status(201).json(await this.policies.createPolicy(response.locals.tenant_context, response.locals.validated.body));
  }

  @validateRequest({ query: page_query })
  private async listPolicies(_request: Request, response: TenantResponse<{ query: z.output<typeof page_query> }>): Promise<void> {
    response.json(await this.policies.listPolicies(response.locals.tenant_context, response.locals.validated.query));
  }

  @validateRequest({ params: id_params })
  private async getPolicy(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.policies.getPolicy(response.locals.tenant_context, response.locals.validated.params.id));
  }

  @validateRequest({ params: id_params, body: instruction_policy_patch })
  private async updatePolicy(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; body: z.output<typeof instruction_policy_patch> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    response.json(await this.policies.updatePolicy(response.locals.tenant_context, params.id, body));
  }
}
