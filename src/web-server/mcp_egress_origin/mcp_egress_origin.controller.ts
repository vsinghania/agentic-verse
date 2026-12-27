import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import type { McpEgressOriginInput, McpEgressOriginPatch } from '../../mcp_server/mcp_egress_origin.types.js';
import type { McpEgressOriginServiceInterface } from '../../mcp_server/mcp_egress_origin_service_interface.js';
import { page_query } from '../page.schemas.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';

const origin_input = z.strictObject({
  origin: z.string().min(1).max(512),
}) satisfies z.ZodType<McpEgressOriginInput>;

const origin_patch = z.strictObject({ enabled: z.boolean() }) satisfies z.ZodType<McpEgressOriginPatch>;

export class McpEgressOriginController {
  constructor(private readonly origins: McpEgressOriginServiceInterface) {}

  registerRoutes(): Router {
    const router = Router();
    router.post('/', this.approveOrigin.bind(this));
    router.get('/', this.listOrigins.bind(this));
    router.patch('/:id', this.updateOrigin.bind(this));
    return router;
  }

  @validateRequest({ body: origin_input })
  private async approveOrigin(_request: Request, response: TenantResponse<{ body: z.output<typeof origin_input> }>): Promise<void> {
    response.status(201).json(await this.origins.approveOrigin(response.locals.tenant_context, response.locals.validated.body));
  }

  @validateRequest({ query: page_query })
  private async listOrigins(_request: Request, response: TenantResponse<{ query: z.output<typeof page_query> }>): Promise<void> {
    response.json(await this.origins.listOrigins(response.locals.tenant_context, response.locals.validated.query));
  }

  @validateRequest({ params: id_params, body: origin_patch })
  private async updateOrigin(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; body: z.output<typeof origin_patch> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    response.json(await this.origins.updateOrigin(response.locals.tenant_context, params.id, body));
  }
}
