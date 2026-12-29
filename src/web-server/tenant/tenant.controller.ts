import { Router } from 'express';
import type { Request } from 'express';
import type { z } from 'zod';

import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { key_input } from '../key.schemas.js';
import { page_query } from '../page.schemas.js';
import type { TenantServiceInterface } from '../../tenant/tenant_service_interface.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';

export class TenantController {
  constructor(private readonly tenants: TenantServiceInterface) {}

  registerRoutes(): Router {
    const router = Router();
    router.get('/', this.listKeys.bind(this));
    router.post('/', this.issueKey.bind(this));
    router.post('/:id/revoke', this.revokeKey.bind(this));
    return router;
  }

  @validateRequest({ query: page_query })
  private async listKeys(_request: Request, response: TenantResponse<{ query: z.output<typeof page_query> }>): Promise<void> {
    response.json(await this.tenants.listKeys(response.locals.tenant_context, response.locals.validated.query));
  }

  @validateRequest({ body: key_input })
  private async issueKey(_request: Request, response: TenantResponse<{ body: z.output<typeof key_input> }>): Promise<void> {
    response.status(201).json(await this.tenants.issueKey(response.locals.tenant_context, response.locals.validated.body));
  }

  @validateRequest({ params: id_params })
  private async revokeKey(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.tenants.revokeKey(response.locals.tenant_context, response.locals.validated.params.id));
  }
}
