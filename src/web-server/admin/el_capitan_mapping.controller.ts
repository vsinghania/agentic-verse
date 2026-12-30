import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import { concurrency_per_subscription, supplied_api_key } from '../../el_capitan/el_capitan.schemas.js';
import type { ElCapitanMappingView } from '../../el_capitan/el_capitan.types.js';
import type { ElCapitanMappingServiceInterface } from '../../el_capitan/el_capitan_mapping_service_interface.js';
import { NotFoundError } from '../../lib/app_error.js';
import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { id_params } from '../path.schemas.js';
import type { OperatorResponse } from '../response.types.js';

const expected_revision = z.string().regex(/^[1-9][0-9]{0,18}$/).transform(BigInt).optional();
const revision_input = z.strictObject({ expected_revision }).prefault({});
// The broker URL is read from El Capitan. Without a replacement key, the stored one reads it.
const rotation_input = z.strictObject({ api_key: supplied_api_key.optional(), expected_revision }).prefault({});
// Tenant IDs, the endpoint and the definitions are fixed, so concurrency is the only setting.
const settings_input = z.strictObject({ concurrency_per_subscription, expected_revision });

type MappingRequest<Body extends z.ZodType> = OperatorResponse<{ params: z.output<typeof id_params>; body: z.output<Body> }>;

/** The El Capitan mapping of the tenant in the path. Each change can be bound to the revision the operator last saw. */
export class ElCapitanMappingController {
  constructor(private readonly mappings: ElCapitanMappingServiceInterface) {}

  registerRoutes(): Router {
    const router = Router({ mergeParams: true });
    router.get('/', this.getMapping.bind(this));
    router.patch('/', this.updateMapping.bind(this));
    router.post('/rotate', this.rotateCredentials.bind(this));
    router.post('/enable', this.enableMapping.bind(this));
    router.post('/disable', this.disableMapping.bind(this));
    return router;
  }

  @validateRequest({ params: id_params })
  private async getMapping(
    _request: Request,
    response: OperatorResponse<{ params: z.output<typeof id_params> }>,
  ): Promise<void> {
    response.json(await this.requireMapping(response.locals.validated.params.id));
  }

  @validateRequest({ params: id_params, body: settings_input })
  private async updateMapping(_request: Request, response: MappingRequest<typeof settings_input>): Promise<void> {
    const { params, body } = response.locals.validated;
    const { id } = await this.requireMapping(params.id);
    const update = { concurrency_per_subscription: body.concurrency_per_subscription };
    response.json(await this.mappings.updateMapping(id, update, this.requestSignal(), body.expected_revision));
  }

  @validateRequest({ params: id_params, body: rotation_input })
  private async rotateCredentials(_request: Request, response: MappingRequest<typeof rotation_input>): Promise<void> {
    const { params, body } = response.locals.validated;
    const { id } = await this.requireMapping(params.id);
    response.json(await this.mappings.refreshCredentials(id, body.api_key, this.requestSignal(), body.expected_revision));
  }

  @validateRequest({ params: id_params, body: revision_input })
  private async enableMapping(_request: Request, response: MappingRequest<typeof revision_input>): Promise<void> {
    const { params, body } = response.locals.validated;
    const { id } = await this.requireMapping(params.id);
    response.json(await this.mappings.enableMapping(id, this.requestSignal(), body.expected_revision));
  }

  @validateRequest({ params: id_params, body: revision_input })
  private async disableMapping(_request: Request, response: MappingRequest<typeof revision_input>): Promise<void> {
    const { params, body } = response.locals.validated;
    const { id } = await this.requireMapping(params.id);
    response.json(await this.mappings.disableMapping(id, body.expected_revision));
  }

  private async requireMapping(tenant_id: string): Promise<ElCapitanMappingView> {
    const mapping = await this.mappings.findTenantMapping(tenant_id);
    if (!mapping) {
      throw new NotFoundError('Tenant mapping not found');
    }
    return mapping;
  }

  // A change is complete or absent and returns no secret, so it does not stop when the caller disconnects. Every engine
  // request has its own timeout.
  private requestSignal(): AbortSignal {
    return new AbortController().signal;
  }
}
