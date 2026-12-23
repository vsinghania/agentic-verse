import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../page.schemas.js';
import { credential_binding_key, credential_mechanism } from '../../credential/credential.schemas.js';
import type { McpAuthBinding, McpServerInput, McpServerPatch } from '../../mcp_server/mcp_server.types.js';
import type { McpServerServiceInterface } from '../../mcp_server/mcp_server_service_interface.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';


const mcp_auth_binding = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('none') }),
  z.strictObject({
    scope: z.literal('tenant'),
    credential_id: z.uuid(),
    mechanism: credential_mechanism,
  }),
  z.strictObject({
    scope: z.literal('subject'),
    discovery_subject_id: z.uuid(),
    binding_key: credential_binding_key,
    mechanism: credential_mechanism,
  }),
]) satisfies z.ZodType<McpAuthBinding>;

const endpoint_url = z.string().trim().min(1).max(2048);
const name = z.string().trim().min(1).max(120);

const mcp_server_input = z.strictObject({
  name,
  endpoint_url,
  auth: mcp_auth_binding.default({ scope: 'none' }),
}) satisfies z.ZodType<McpServerInput>;

const mcp_server_patch = z.strictObject({
  name: name.optional(),
  endpoint_url: endpoint_url.optional(),
  auth: mcp_auth_binding.optional(),
  status: z.enum(['active', 'disabled']).optional(),
}).refine((value) =>
  value.name !== undefined || value.endpoint_url !== undefined || value.auth !== undefined || value.status !== undefined,
) satisfies z.ZodType<McpServerPatch>;

export class McpServerController {
  constructor(private readonly servers: McpServerServiceInterface) {}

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
