import { Router } from 'express';
import type { Request } from 'express';
import type { z } from 'zod';

import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { tool_list_query, tool_patch } from '../../tool/tool.types.js';
import type { ToolService } from '../../tool/tool_service.js';
import { id_params } from '../response.types.js';
import type { TenantResponse } from '../response.types.js';


export class ToolController {
  constructor(private readonly tools: ToolService) {}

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
