import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import type { CredentialServiceInterface } from '../../credential/credential_service_interface.js';
import { credential_binding_key } from '../../credential/credential.schemas.js';
import type { CredentialHeader, CredentialInput, CredentialRotation } from '../../credential/credential.types.js';
import { subject_external_ref } from '../../subject/subject.schemas.js';
import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../page.schemas.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';


const credential_header = z.enum(['x-api-key', 'api-key']) satisfies z.ZodType<CredentialHeader>;

const origin = z.string().max(512).refine((value) => {
  const url = URL.parse(value);
  return url && (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
}).transform((value) => new URL(value).origin);

const rotation_fields = {
  secret: z.string().regex(/^[!-~]{1,4096}$/),
  expires_at: z.iso.datetime().transform((value) => new Date(value)).nullable().optional(),
};

const credential_fields = {
  ...rotation_fields,
  binding_key: credential_binding_key,
  allowed_origin: origin,
  subject_external_ref: subject_external_ref.optional(),
};

const credential_input = z.discriminatedUnion('mechanism', [
  z.strictObject({ ...credential_fields, mechanism: z.literal('bearer') }),
  z.strictObject({
    ...credential_fields,
    mechanism: z.literal('api_key'),
    header_name: credential_header.default('x-api-key'),
  }),
]) satisfies z.ZodType<CredentialInput>;

const credential_rotation = z.strictObject(rotation_fields) satisfies z.ZodType<CredentialRotation>;

export class CredentialController {
  constructor(private readonly credentials: CredentialServiceInterface) {}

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
