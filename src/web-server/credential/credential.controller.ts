import { Router } from 'express';
import type { Request } from 'express';
import type { z } from 'zod';

import type { CredentialService } from '../../credential/credential_service.js';
import { credential_input, credential_rotation } from '../../credential/credential.types.js';
import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../../lib/pagination.js';
import { id_params } from '../response.types.js';
import type { TenantResponse } from '../response.types.js';


export class CredentialController {
  constructor(private readonly credentials: CredentialService) {}

  registerRoutes(): Router {
    const router = Router();
    router.post('/', this.createCredential.bind(this));
    router.get('/', this.listCredentials.bind(this));
    router.get('/:id', this.getCredential.bind(this));
    router.patch('/:id', this.rotateCredential.bind(this));
    router.post('/:id/revoke', this.revokeCredential.bind(this));
    return router;
  }

  @validateRequest({ body: credential_input })
  private async createCredential(_request: Request, response: TenantResponse<{ body: z.output<typeof credential_input> }>): Promise<void> {
    response.status(201).json(await this.credentials.createCredential(response.locals.tenant_context, response.locals.validated.body));
  }

  @validateRequest({ query: page_query })
  private async listCredentials(_request: Request, response: TenantResponse<{ query: z.output<typeof page_query> }>): Promise<void> {
    response.json(await this.credentials.listCredentials(response.locals.tenant_context, response.locals.validated.query));
  }

  @validateRequest({ params: id_params })
  private async getCredential(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.credentials.getCredential(response.locals.tenant_context, response.locals.validated.params.id));
  }

  @validateRequest({ params: id_params, body: credential_rotation })
  private async rotateCredential(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; body: z.output<typeof credential_rotation> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    response.json(await this.credentials.rotateCredential(response.locals.tenant_context, params.id, body));
  }

  @validateRequest({ params: id_params })
  private async revokeCredential(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.credentials.revokeCredential(response.locals.tenant_context, response.locals.validated.params.id));
  }
}
