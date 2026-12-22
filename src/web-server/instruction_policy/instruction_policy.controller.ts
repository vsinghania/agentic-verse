import { Router } from 'express';
import type { Request } from 'express';
import type { z } from 'zod';

import { instruction_policy_input, instruction_policy_patch } from '../../instruction_policy/instruction_policy.types.js';
import type { InstructionPolicyService } from '../../instruction_policy/instruction_policy_service.js';
import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../../lib/pagination.js';
import { id_params } from '../response.types.js';
import type { TenantResponse } from '../response.types.js';


export class InstructionPolicyController {
  constructor(private readonly policies: InstructionPolicyService) {}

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
