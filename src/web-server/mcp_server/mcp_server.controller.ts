import { Router } from 'express';
import type { Request } from 'express';
import type { z } from 'zod';

import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../../lib/pagination.js';
import { mcp_server_input, mcp_server_patch } from '../../mcp_server/mcp_server.types.js';
import type { McpServerService } from '../../mcp_server/mcp_server_service.js';
import { id_params } from '../response.types.js';
import type { TenantResponse } from '../response.types.js';


export class McpServerController {
  constructor(private readonly servers: McpServerService) {}

  registerRoutes(): Router {
    const router = Router();
    router.post('/', this.registerServer.bind(this));
    router.get('/', this.listServers.bind(this));
    router.get('/:id', this.getServer.bind(this));
    router.patch('/:id', this.updateServer.bind(this));
    router.get('/:id/tools', this.listServerTools.bind(this));
    router.post('/:id/refresh', this.refreshServer.bind(this));
    return router;
  }

  @validateRequest({ body: mcp_server_input })
  private async registerServer(_request: Request, response: TenantResponse<{ body: z.output<typeof mcp_server_input> }>): Promise<void> {
    response.status(201).json(await this.servers.registerServer(response.locals.tenant_context, response.locals.validated.body));
  }

  @validateRequest({ query: page_query })
  private async listServers(_request: Request, response: TenantResponse<{ query: z.output<typeof page_query> }>): Promise<void> {
    response.json(await this.servers.listServers(response.locals.tenant_context, response.locals.validated.query));
  }

  @validateRequest({ params: id_params })
  private async getServer(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.servers.getServer(response.locals.tenant_context, response.locals.validated.params.id));
  }

  @validateRequest({ params: id_params, body: mcp_server_patch })
  private async updateServer(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; body: z.output<typeof mcp_server_patch> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    response.json(await this.servers.updateServer(response.locals.tenant_context, params.id, body));
  }

  @validateRequest({ params: id_params, query: page_query })
  private async listServerTools(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; query: z.output<typeof page_query> }>,
  ): Promise<void> {
    const { params, query } = response.locals.validated;
    response.json(await this.servers.listServerTools(response.locals.tenant_context, params.id, query));
  }

  @validateRequest({ params: id_params })
  private async refreshServer(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.servers.refreshServer(response.locals.tenant_context, response.locals.validated.params.id));
  }
}
