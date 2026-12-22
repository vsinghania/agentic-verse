import { Router } from 'express';
import type { Response } from 'express';
import { z } from 'zod';

import type { AgentService } from '../../agent/agent_service.js';
import { agent_config, agent_create, agent_patch, version_number, version_page } from '../../agent/types/agent.types.js';
import type { AgentCreate } from '../../agent/types/agent.types.js';
import { RequestDto, validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../../lib/pagination.js';
import type { PageQuery } from '../../lib/pagination.js';
import type { TenantAuth } from '../middlewares/tenant_auth.js';

const id_params = z.object({ id: z.uuid() });
const version_params = id_params.extend({
  version: z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(version_number),
});
const patch_request = z.object({ params: id_params, body: agent_patch });
const version_request = z.object({ params: id_params, body: z.strictObject({ config: agent_config }) });
const version_list_request = z.object({ params: id_params, query: version_page });
const upgrade_request = z.object({ params: id_params, body: z.strictObject({ source_version: version_number }) });

export class AgentController {
  constructor(private readonly agents: AgentService, private readonly auth: TenantAuth) {}

  createRouter(): Router {
    const router = Router();
    router.get('/', (request, response) => this.listAgents(new RequestDto(request.query), response));
    router.post('/', (request, response) => this.createAgent(new RequestDto(request.body), response));
    router.get('/:id', (request, response) => this.getAgent(new RequestDto(request.params), response));
    router.patch('/:id', (request, response) => {
      return this.updateAgent(new RequestDto({ params: request.params, body: request.body }), response);
    });
    router.post('/:id/disable', (request, response) => this.disableAgent(new RequestDto(request.params), response));
    router.post('/:id/versions', (request, response) => {
      return this.publishVersion(new RequestDto({ params: request.params, body: request.body }), response);
    });
    router.get('/:id/versions', (request, response) => {
      return this.listVersions(new RequestDto({ params: request.params, query: request.query }), response);
    });
    router.get('/:id/versions/:version', (request, response) => {
      return this.getVersion(new RequestDto(request.params), response);
    });
    router.post('/:id/upgrade', (request, response) => {
      return this.upgradeAgent(new RequestDto({ params: request.params, body: request.body }), response);
    });
    return router;
  }

  createGlobalRouter(): Router {
    const router = Router();
    router.get('/', (request, response) => this.listGlobalAgents(new RequestDto(request.query), response));
    router.get('/:id', (request, response) => this.getGlobalAgent(new RequestDto(request.params), response));
    return router;
  }

  @validateRequest(page_query)
  private async listAgents(dto: RequestDto<PageQuery>, response: Response): Promise<void> {
    response.json(await this.agents.listAgents(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(agent_create)
  private async createAgent(dto: RequestDto<AgentCreate>, response: Response): Promise<void> {
    response.status(201).json(await this.agents.createAgent(this.auth.requireContext(response), dto.value));
  }

  @validateRequest(id_params)
  private async getAgent(dto: RequestDto<{ id: string }>, response: Response): Promise<void> {
    response.json(await this.agents.getAgent(this.auth.requireContext(response), dto.value.id));
  }

  @validateRequest(patch_request)
  private async updateAgent(dto: RequestDto<z.output<typeof patch_request>>, response: Response): Promise<void> {
    const { params, body } = dto.value;
    response.json(await this.agents.updateAgent(this.auth.requireContext(response), params.id, body));
  }

  @validateRequest(id_params)
  private async disableAgent(dto: RequestDto<{ id: string }>, response: Response): Promise<void> {
    response.json(await this.agents.updateAgent(this.auth.requireContext(response), dto.value.id, { status: 'disabled' }));
  }

  @validateRequest(version_request)
  private async publishVersion(dto: RequestDto<z.output<typeof version_request>>, response: Response): Promise<void> {
    const { params, body } = dto.value;
    const version = await this.agents.publishVersion(this.auth.requireContext(response), params.id, body.config);
    response.status(201).json(version);
  }

  @validateRequest(version_list_request)
  private async listVersions(dto: RequestDto<z.output<typeof version_list_request>>, response: Response): Promise<void> {
    const { params, query } = dto.value;
    response.json(await this.agents.listVersions(this.auth.requireContext(response), params.id, query));
  }

  @validateRequest(version_params)
  private async getVersion(dto: RequestDto<z.output<typeof version_params>>, response: Response): Promise<void> {
    const { id, version } = dto.value;
    response.json(await this.agents.getVersion(this.auth.requireContext(response), id, version));
  }

  @validateRequest(upgrade_request)
  private async upgradeAgent(dto: RequestDto<z.output<typeof upgrade_request>>, response: Response): Promise<void> {
    const { params, body } = dto.value;
    const version = await this.agents.upgradeAgent(this.auth.requireContext(response), params.id, body.source_version);
    response.json(version);
  }

  @validateRequest(page_query)
  private async listGlobalAgents(dto: RequestDto<PageQuery>, response: Response): Promise<void> {
    this.auth.requireContext(response);
    response.json(await this.agents.listGlobalAgents(dto.value));
  }

  @validateRequest(id_params)
  private async getGlobalAgent(dto: RequestDto<{ id: string }>, response: Response): Promise<void> {
    this.auth.requireContext(response);
    response.json(await this.agents.getGlobalAgent(dto.value.id));
  }
}
