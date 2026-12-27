import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import type { RetrySafety, ToolListQuery, ToolPatch } from '../../tool/tool.types.js';
import { page_query } from '../page.schemas.js';
import type { ToolServiceInterface } from '../../tool/tool_service_interface.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';


const retry_safety = z.enum(['read_only', 'idempotent', 'non_idempotent', 'unknown']) satisfies z.ZodType<RetrySafety>;
const tool_patch = z.strictObject({
  retry_safety: retry_safety.optional(),
  idempotency_key_supported: z.boolean().optional(),
  enabled: z.boolean().optional(),
}).refine((value) =>
  value.retry_safety !== undefined || value.idempotency_key_supported !== undefined || value.enabled !== undefined,
) satisfies z.ZodType<ToolPatch>;

const tool_list_query = page_query.extend({ mcp_server_id: z.uuid().optional() }) satisfies z.ZodType<ToolListQuery>;

export class ToolController {
  constructor(private readonly tools: ToolServiceInterface) {}

  registerRoutes(): Router {
    const router = Router();
    router.get('/', this.listTools.bind(this));
    router.get('/:id', this.getTool.bind(this));
    router.patch('/:id', this.updateTool.bind(this));
    return router;
  }

  @validateRequest({ query: tool_list_query })
  private async listTools(_request: Request, response: TenantResponse<{ query: z.output<typeof tool_list_query> }>): Promise<void> {
    response.json(await this.tools.listTools(response.locals.tenant_context, response.locals.validated.query));
  }

  @validateRequest({ params: id_params })
  private async getTool(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.tools.getTool(response.locals.tenant_context, response.locals.validated.params.id));
  }

  @validateRequest({ params: id_params, body: tool_patch })
  private async updateTool(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; body: z.output<typeof tool_patch> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    response.json(await this.tools.updateTool(response.locals.tenant_context, params.id, body));
  }
}
