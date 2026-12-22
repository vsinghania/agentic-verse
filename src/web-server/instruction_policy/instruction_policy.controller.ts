import { Router } from 'express';
import type { Response } from 'express';
import { z } from 'zod';

import { instruction_policy_input, instruction_policy_patch } from '../../instruction_policy/instruction_policy.types.js';
import type { InstructionPolicyInput } from '../../instruction_policy/instruction_policy.types.js';
import type { InstructionPolicyService } from '../../instruction_policy/instruction_policy_service.js';
import { RequestDto, validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../../lib/pagination.js';
import type { PageQuery } from '../../lib/pagination.js';
import type { TenantAuth } from '../middlewares/tenant_auth.js';

const id_params = z.object({ id: z.uuid() });
const patch_request = z.object({ params: id_params, body: instruction_policy_patch });

export class InstructionPolicyController {
  constructor(private readonly policies: InstructionPolicyService, private readonly auth: TenantAuth) {}

  createRouter(): Router {
    const router = Router();
    router.post('/', (request, response) => this.createPolicy(new RequestDto(request.body), response));
    router.get('/', (request, response) => this.listPolicies(new RequestDto(request.query), response));
    router.get('/:id', (request, response) => this.getPolicy(new RequestDto(request.params), response));
    router.patch('/:id', (request, response) => {
      return this.updatePolicy(new RequestDto({ params: request.params, body: request.body }), response);
    });
    return router;
  }

  @validateRequest(instruction_policy_input)
  private async createPolicy(dto: RequestDto<InstructionPolicyInput>, response: Response): Promise<void> {
    response.status(201).json(await this.policies.createPolicy(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(page_query)
  private async listPolicies(dto: RequestDto<PageQuery>, response: Response): Promise<void> {
    response.json(await this.policies.listPolicies(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(id_params)
  private async getPolicy(dto: RequestDto<{ id: string }>, response: Response): Promise<void> {
    response.json(await this.policies.getPolicy(this.auth.requireContext(response), dto.value.id));
  }

  @validateRequest(patch_request)
  private async updatePolicy(dto: RequestDto<z.output<typeof patch_request>>, response: Response): Promise<void> {
    const { params, body } = dto.value;
    response.json(await this.policies.updatePolicy(this.auth.requireContext(response), params.id, body));
  }
}
