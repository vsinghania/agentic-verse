import { Router } from 'express';
import type { Response } from 'express';
import { z } from 'zod';

import { RequestDto, validateRequest } from '../../lib/decorators/validation_decorators.js';
import { tool_list_query, tool_patch } from '../../tool/tool.types.js';
import type { ToolListQuery } from '../../tool/tool.types.js';
import type { ToolService } from '../../tool/tool_service.js';
import type { TenantAuth } from '../middlewares/tenant_auth.js';

const id_params = z.object({ id: z.uuid() });
const patch_request = z.object({ params: id_params, body: tool_patch });

export class ToolController {
  constructor(private readonly tools: ToolService, private readonly auth: TenantAuth) {}

  createRouter(): Router {
    const router = Router();
    router.get('/', (request, response) => this.listTools(new RequestDto(request.query), response));
    router.get('/:id', (request, response) => this.getTool(new RequestDto(request.params), response));
    router.patch('/:id', (request, response) => {
      return this.updateTool(new RequestDto({ params: request.params, body: request.body }), response);
    });
    return router;
  }

  @validateRequest(tool_list_query)
  private async listTools(dto: RequestDto<ToolListQuery>, response: Response): Promise<void> {
    response.json(await this.tools.listTools(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(id_params)
  private async getTool(dto: RequestDto<{ id: string }>, response: Response): Promise<void> {
    response.json(await this.tools.getTool(this.auth.requireContext(response), dto.value.id));
  }

  @validateRequest(patch_request)
  private async updateTool(dto: RequestDto<z.output<typeof patch_request>>, response: Response): Promise<void> {
    const { params, body } = dto.value;
    response.json(await this.tools.updateTool(this.auth.requireContext(response), params.id, body));
  }
}
