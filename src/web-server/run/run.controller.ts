import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import { version_number } from '../../agent/agent.schemas.js';
import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { run_create } from '../../run/run.schemas.js';
import type { RunServiceInterface } from '../../run/run_service_interface.js';
import { page_query } from '../page.schemas.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';

const run_headers = z.object({ 'idempotency-key': z.string().trim().min(1).max(128).regex(/^[!-~]+$/) });
const attempt_page = page_query.omit({ after: true }).extend({
  after: z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(version_number).optional(),
});

export class RunController {
  constructor(private readonly runs: RunServiceInterface) {}

  registerRoutes(): Router {
    const router = Router();
    router.post('/', this.createRun.bind(this));
    router.get('/', this.listRuns.bind(this));
    router.get('/:id', this.getRun.bind(this));
    router.get('/:id/attempts', this.listAttempts.bind(this));
    return router;
  }

  @validateRequest({ body: run_create, headers: run_headers })
  private async createRun(
    _request: Request,
    response: TenantResponse<{ body: z.output<typeof run_create>; headers: z.output<typeof run_headers> }>,
  ): Promise<void> {
    const { body, headers } = response.locals.validated;
    const result = await this.runs.createRun(response.locals.tenant_context, body, headers['idempotency-key']);
    response.status(result.created ? 202 : 200).json(result.run);
  }

  @validateRequest({ query: page_query })
  private async listRuns(_request: Request, response: TenantResponse<{ query: z.output<typeof page_query> }>): Promise<void> {
    response.json(await this.runs.listRuns(response.locals.tenant_context, response.locals.validated.query));
  }

  @validateRequest({ params: id_params })
  private async getRun(_request: Request, response: TenantResponse<{ params: z.output<typeof id_params> }>): Promise<void> {
    response.json(await this.runs.getRun(response.locals.tenant_context, response.locals.validated.params.id));
  }

  @validateRequest({ params: id_params, query: attempt_page })
  private async listAttempts(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; query: z.output<typeof attempt_page> }>,
  ): Promise<void> {
    const { params, query } = response.locals.validated;
    const page = await this.runs.listAttempts(response.locals.tenant_context, params.id, query);
    response.json({
      items: page.items.map((attempt) => ({ ...attempt, fencing_token: attempt.fencing_token.toString() })),
      next_cursor: page.next_cursor,
    });
  }
}
