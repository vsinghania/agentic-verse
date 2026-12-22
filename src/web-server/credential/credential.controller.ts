import { Router } from 'express';
import type { Response } from 'express';
import { z } from 'zod';

import type { CredentialService } from '../../credential/credential_service.js';
import { credential_input, credential_rotation } from '../../credential/types/credential.types.js';
import type { CredentialInput, CredentialRotation } from '../../credential/types/credential.types.js';
import { RequestDto, validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../../lib/pagination.js';
import type { PageQuery } from '../../lib/pagination.js';
import type { TenantAuth } from '../middlewares/tenant_auth.js';

const id_params = z.object({ id: z.uuid() });
const rotation_request = z.object({ params: id_params, body: credential_rotation });

export class CredentialController {
  constructor(private readonly credentials: CredentialService, private readonly auth: TenantAuth) {}

  createRouter(): Router {
    const router = Router();
    router.post('/', (request, response) => this.createCredential(new RequestDto(request.body), response));
    router.get('/', (request, response) => this.listCredentials(new RequestDto(request.query), response));
    router.get('/:id', (request, response) => this.getCredential(new RequestDto(request.params), response));
    router.patch('/:id', (request, response) => {
      return this.rotateCredential(new RequestDto({ params: request.params, body: request.body }), response);
    });
    router.post('/:id/revoke', (request, response) => this.revokeCredential(new RequestDto(request.params), response));
    return router;
  }

  @validateRequest(credential_input)
  private async createCredential(dto: RequestDto<CredentialInput>, response: Response): Promise<void> {
    response.status(201).json(await this.credentials.createCredential(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(page_query)
  private async listCredentials(dto: RequestDto<PageQuery>, response: Response): Promise<void> {
    response.json(await this.credentials.listCredentials(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(id_params)
  private async getCredential(dto: RequestDto<{ id: string }>, response: Response): Promise<void> {
    response.json(await this.credentials.getCredential(this.auth.requireContext(response), dto.value.id));
  }

  @validateRequest(rotation_request)
  private async rotateCredential(
    dto: RequestDto<{ params: { id: string }; body: CredentialRotation }>,
    response: Response,
  ): Promise<void> {
    const { params, body } = dto.value;
    response.json(await this.credentials.rotateCredential(this.auth.requireContext(response), params.id, body));
  }

  @validateRequest(id_params)
  private async revokeCredential(dto: RequestDto<{ id: string }>, response: Response): Promise<void> {
    response.json(await this.credentials.revokeCredential(this.auth.requireContext(response), dto.value.id));
  }
}
