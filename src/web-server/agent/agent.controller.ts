import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import { agent_config, version_number } from '../../agent/agent.schemas.js';
import type { AgentCreate, AgentPatch, VersionPage } from '../../agent/agent.types.js';
import type { AgentServiceInterface } from '../../agent/agent_service_interface.js';
import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { page_query } from '../page.schemas.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';

const metadata = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).nullable().default(null),
};
const agent_create = z.strictObject({ ...metadata, config: agent_config }) satisfies z.ZodType<AgentCreate>;
const agent_patch = z.strictObject({
  name: metadata.name.optional(),
  description: metadata.description.unwrap().optional(),
}).refine((value) => value.name !== undefined || value.description !== undefined) satisfies z.ZodType<AgentPatch>;

const version_page = page_query.omit({ after: true }).extend({
  after: z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(version_number).optional(),
}) satisfies z.ZodType<VersionPage>;

const version_params = id_params.extend({
  version: z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(version_number),
});

const version_body = z.strictObject({ config: agent_config });

const upgrade_body = z.strictObject({ source_version: version_number });

export class AgentController {
  constructor(private readonly agents: AgentServiceInterface) {}

  registerRoutes(): Router {
    const router = Router();
    router.get('/', this.listAgents.bind(this));
    router.post('/', this.createAgent.bind(this));
    router.get('/:id', this.getAgent.bind(this));
    router.patch('/:id', this.updateAgent.bind(this));
    router.post('/:id/disable', this.disableAgent.bind(this));
    router.post('/:id/versions', this.publishVersion.bind(this));
    router.get('/:id/versions', this.listVersions.bind(this));
    router.get('/:id/versions/:version', this.getVersion.bind(this));
    router.post('/:id/upgrade', this.upgradeAgent.bind(this));
    return router;
  }

  registerGlobalRoutes(): Router {
    const router = Router();
    router.get('/', this.listGlobalAgents.bind(this));
    router.get('/:id', this.getGlobalAgent.bind(this));
    return router;
  }

  @validateRequest({ query: page_query })
  private async listAgents(_request: Request, response: TenantResponse<{ query: z.output<typeof page_query> }>): Promise<void> {
    response.json(await this.agents.listAgents(response.locals.tenant_context, response.locals.validated.query));
  }

  @validateRequest({ body: agent_create })
  private async createAgent(_request: Request, response: TenantResponse<{ body: z.output<typeof agent_create> }>): Promise<void> {
    response.status(201).json(await this.agents.createAgent(response.locals.tenant_context, response.locals.validated.body));
  }

  @validateRequest({ params: id_params })
  private async getAgent(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.agents.getAgent(response.locals.tenant_context, response.locals.validated.params.id));
  }

  @validateRequest({ params: id_params, body: agent_patch })
  private async updateAgent(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; body: z.output<typeof agent_patch> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    response.json(await this.agents.updateAgent(response.locals.tenant_context, params.id, body));
  }

  @validateRequest({ params: id_params })
  private async disableAgent(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.agents.updateAgent(response.locals.tenant_context, response.locals.validated.params.id, { status: 'disabled' }));
  }

  @validateRequest({ params: id_params, body: version_body })
  private async publishVersion(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; body: z.output<typeof version_body> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    const version = await this.agents.publishVersion(response.locals.tenant_context, params.id, body.config);
    response.status(201).json(version);
  }

  @validateRequest({ params: id_params, query: version_page })
  private async listVersions(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; query: z.output<typeof version_page> }>,
  ): Promise<void> {
    const { params, query } = response.locals.validated;
    response.json(await this.agents.listVersions(response.locals.tenant_context, params.id, query));
  }

  @validateRequest({ params: version_params })
  private async getVersion(_request: Request, response: TenantResponse<{ params: z.output<typeof version_params> }>): Promise<void> {
    const { id, version } = response.locals.validated.params;
    response.json(await this.agents.getVersion(response.locals.tenant_context, id, version));
  }

  @validateRequest({ params: id_params, body: upgrade_body })
  private async upgradeAgent(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; body: z.output<typeof upgrade_body> }>,
  ): Promise<void> {
    const { params, body } = response.locals.validated;
    const version = await this.agents.upgradeAgent(response.locals.tenant_context, params.id, body.source_version);
    response.json(version);
  }

  @validateRequest({ query: page_query })
  private async listGlobalAgents(_request: Request, response: TenantResponse<{ query: z.output<typeof page_query> }>): Promise<void> {
    response.json(await this.agents.listGlobalAgents(response.locals.validated.query));
  }

  @validateRequest({ params: id_params })
  private async getGlobalAgent(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.agents.getGlobalAgent(response.locals.validated.params.id));
  }
}
