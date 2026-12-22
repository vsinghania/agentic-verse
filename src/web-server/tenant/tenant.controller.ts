import { Router } from 'express';
import type { Response } from 'express';
import { z } from 'zod';

import { RequestDto, validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../../lib/pagination.js';
import type { PageQuery } from '../../lib/pagination.js';
import type { TenantService } from '../../tenant/tenant_service.js';
import { key_input } from '../../tenant/types/tenant.types.js';
import type { TenantAuth } from '../middlewares/tenant_auth.js';

const key_params = z.object({ id: z.uuid() });

export class TenantController {
  constructor(private readonly tenants: TenantService, private readonly auth: TenantAuth) {}

  createRouter(): Router {
    const router = Router();
    router.get('/', (request, response) => this.listKeys(new RequestDto(request.query), response));
    router.post('/', (request, response) => this.issueKey(new RequestDto(request.body), response));
    router.post('/:id/revoke', (request, response) => this.revokeKey(new RequestDto(request.params), response));
    return router;
  }

  @validateRequest(page_query)
  private async listKeys(dto: RequestDto<PageQuery>, response: Response): Promise<void> {
    response.json(await this.tenants.listKeys(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(key_input)
  private async issueKey(dto: RequestDto<z.output<typeof key_input>>, response: Response): Promise<void> {
    response.status(201).json(await this.tenants.issueKey(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(key_params)
  private async revokeKey(dto: RequestDto<z.output<typeof key_params>>, response: Response): Promise<void> {
    response.json(await this.tenants.revokeKey(this.auth.requireContext(response), dto.value.id));
  }
}
