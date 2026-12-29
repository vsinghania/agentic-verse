import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import { el_capitan_connection } from '../../el_capitan/el_capitan.schemas.js';
import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import type { TenantAdministrationInterface } from '../../tenant/tenant_administration_interface.js';
import type { TenantPatch } from '../../tenant/tenant.types.js';
import type { TenantProvisioningInput } from '../../tenant_provisioning/tenant_provisioning.types.js';
import type {
  TenantProvisioningServiceInterface,
} from '../../tenant_provisioning/tenant_provisioning_service_interface.js';
import { idempotency_headers } from '../header.schemas.js';
import { key_input } from '../key.schemas.js';
import { page_query } from '../page.schemas.js';
import { id_params } from '../path.schemas.js';
import type { OperatorResponse } from '../response.types.js';

const tenant_name = z.string().trim().min(1).max(120);
const provisioning_input = z.strictObject({
  name: tenant_name,
  initial_api_key: z.strictObject({ label: key_input.shape.label.default('Initial key') }).prefault({}),
  el_capitan: el_capitan_connection,
}) satisfies z.ZodType<TenantProvisioningInput>;
const tenant_patch = z.strictObject({
  name: tenant_name.optional(),
  status: z.enum(['active', 'suspended']).optional(),
}).refine((patch) => patch.name !== undefined || patch.status !== undefined) satisfies z.ZodType<TenantPatch>;
const key_params = id_params.extend({ key_id: z.uuid() });

type IdParams = { params: z.output<typeof id_params> };

export class TenantAdminController {
  constructor(
    private readonly provisioning: TenantProvisioningServiceInterface,
    private readonly tenants: TenantAdministrationInterface,
  ) {}

  registerRoutes(): Router {
    const router = Router();
    router.post('/', this.provisionTenant.bind(this));
    router.get('/', this.listTenants.bind(this));
    router.get('/:id', this.getTenant.bind(this));
    router.patch('/:id', this.updateTenant.bind(this));
    router.post('/:id/api-keys', this.issueKey.bind(this));
    router.get('/:id/api-keys', this.listKeys.bind(this));
    router.post('/:id/api-keys/:key_id/revoke', this.revokeKey.bind(this));
    return router;
  }

  @validateRequest({ body: provisioning_input, headers: idempotency_headers })
  private async provisionTenant(
    _request: Request,
    response: OperatorResponse<{
      body: z.output<typeof provisioning_input>;
      headers: z.output<typeof idempotency_headers>;
    }>,
  ): Promise<void> {
    const { body, headers } = response.locals.validated;
    const caller = new AbortController();
    const disconnect = () => caller.abort();
    response.once('close', disconnect);
    try {
      const { result, created } = await this.provisioning.provisionTenant(body, headers['idempotency-key'], caller.signal);
      response.status(created ? 201 : 200).json(result);
    } finally {
      response.off('close', disconnect);
    }
  }

  @validateRequest({ query: page_query })
  private async listTenants(_request: Request, response: OperatorResponse<{ query: z.output<typeof page_query> }>): Promise<void> {
    response.json(await this.provisioning.listTenants(response.locals.validated.query));
  }

  @validateRequest({ params: id_params })
  private async getTenant(_request: Request, response: OperatorResponse<IdParams>): Promise<void> {
    response.json(await this.provisioning.getTenant(response.locals.validated.params.id));
  }

  @validateRequest({ params: id_params, body: tenant_patch })
  private async updateTenant(
    _request: Request,
    response: OperatorResponse<IdParams & { body: z.output<typeof tenant_patch> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    response.json(await this.provisioning.updateTenant(params.id, body));
  }

  @validateRequest({ params: id_params, body: key_input })
  private async issueKey(
    _request: Request,
    response: OperatorResponse<IdParams & { body: z.output<typeof key_input> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    response.status(201).json(await this.tenants.issueTenantKey(params.id, body));
  }

  @validateRequest({ params: id_params, query: page_query })
  private async listKeys(
    _request: Request,
    response: OperatorResponse<IdParams & { query: z.output<typeof page_query> }>,
  ): Promise<void> {
    const { params, query } = response.locals.validated;
    response.json(await this.tenants.listTenantKeys(params.id, query));
  }

  @validateRequest({ params: key_params })
  private async revokeKey(_request: Request, response: OperatorResponse<{ params: z.output<typeof key_params> }>): Promise<void> {
    const { id, key_id } = response.locals.validated.params;
    response.json(await this.tenants.revokeTenantKey(id, key_id));
  }
}
