import { Router } from 'express';
import type { Response } from 'express';
import { z } from 'zod';

import { RequestDto, validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../../lib/pagination.js';
import type { PageQuery } from '../../lib/pagination.js';
import { mcp_server_input, mcp_server_patch } from '../../mcp_server/mcp_server.types.js';
import type { McpServerInput } from '../../mcp_server/mcp_server.types.js';
import type { McpServerService } from '../../mcp_server/mcp_server_service.js';
import type { TenantAuth } from '../middlewares/tenant_auth.js';

const id_params = z.object({ id: z.uuid() });
const server_tools_request = z.object({ params: id_params, query: page_query });
const patch_request = z.object({ params: id_params, body: mcp_server_patch });

export class McpServerController {
  constructor(private readonly servers: McpServerService, private readonly auth: TenantAuth) {}

  createRouter(): Router {
    const router = Router();
    router.post('/', (request, response) => this.registerServer(new RequestDto(request.body), response));
    router.get('/', (request, response) => this.listServers(new RequestDto(request.query), response));
    router.get('/:id', (request, response) => this.getServer(new RequestDto(request.params), response));
    router.patch('/:id', (request, response) => {
      return this.updateServer(new RequestDto({ params: request.params, body: request.body }), response);
    });
    router.get('/:id/tools', (request, response) => {
      return this.listServerTools(new RequestDto({ params: request.params, query: request.query }), response);
    });
    router.post('/:id/refresh', (request, response) => this.refreshServer(new RequestDto(request.params), response));
    return router;
  }

  @validateRequest(mcp_server_input)
  private async registerServer(dto: RequestDto<McpServerInput>, response: Response): Promise<void> {
    response.status(201).json(await this.servers.registerServer(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(page_query)
  private async listServers(dto: RequestDto<PageQuery>, response: Response): Promise<void> {
    response.json(await this.servers.listServers(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(id_params)
  private async getServer(dto: RequestDto<{ id: string }>, response: Response): Promise<void> {
    response.json(await this.servers.getServer(this.auth.requireContext(response), dto.value.id));
  }

  @validateRequest(patch_request)
  private async updateServer(dto: RequestDto<z.output<typeof patch_request>>, response: Response): Promise<void> {
    const { params, body } = dto.value;
    response.json(await this.servers.updateServer(this.auth.requireContext(response), params.id, body));
  }

  @validateRequest(server_tools_request)
  private async listServerTools(
    dto: RequestDto<z.output<typeof server_tools_request>>,
    response: Response,
  ): Promise<void> {
    const { params, query } = dto.value;
    response.json(await this.servers.listServerTools(this.auth.requireContext(response), params.id, query));
  }

  @validateRequest(id_params)
  private async refreshServer(dto: RequestDto<{ id: string }>, response: Response): Promise<void> {
    response.json(await this.servers.refreshServer(this.auth.requireContext(response), dto.value.id));
  }
}
