import { Router, type Request } from 'express';
import { z } from 'zod';

import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import type { RunServiceInterface } from '../../run/run_service_interface.js';
import { session_create } from '../../session/session.schemas.js';
import type { SessionServiceInterface } from '../../session/session_service_interface.js';
import { page_query } from '../page.schemas.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';

const turn_page = page_query.extend({
  after: z.string().regex(/^[1-9][0-9]{0,18}$/).refine((value) => value.length < 19 || value <= '9223372036854775807').optional(),
});

type SessionResponse = TenantResponse<{ params: z.output<typeof id_params> }>;

export class SessionController {
  constructor(
    private readonly sessions: SessionServiceInterface,
    private readonly runs: RunServiceInterface,
  ) {}

  registerRoutes(): Router {
    const router = Router();
    router.post('/', this.createSession.bind(this));
    router.get('/', this.listSessions.bind(this));
    router.get('/:id', this.getSession.bind(this));
    router.get('/:id/runs', this.listRuns.bind(this));
    router.post('/:id/resume', this.resumeSession.bind(this));
    return router;
  }

  @validateRequest({ body: session_create })
  private async createSession(_request: Request, response: TenantResponse<{ body: z.output<typeof session_create> }>) {
    const session = await this.sessions.createSession(response.locals.tenant_context, response.locals.validated.body);
    response.status(201).json(session);
  }

  @validateRequest({ query: page_query })
  private async listSessions(_request: Request, response: TenantResponse<{ query: z.output<typeof page_query> }>) {
    response.json(await this.sessions.listSessions(response.locals.tenant_context, response.locals.validated.query));
  }

  @validateRequest({ params: id_params })
  private async getSession(_request: Request, response: SessionResponse) {
    response.json(await this.sessions.getSession(response.locals.tenant_context, response.locals.validated.params.id));
  }

  @validateRequest({ params: id_params, query: turn_page })
  private async listRuns(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; query: z.output<typeof turn_page> }>,
  ) {
    const { params, query } = response.locals.validated;
    response.json(await this.runs.listSessionRuns(response.locals.tenant_context, params.id, query));
  }

  @validateRequest({ params: id_params })
  private async resumeSession(_request: Request, response: SessionResponse) {
    response.json(await this.sessions.resumeSession(response.locals.tenant_context, response.locals.validated.params.id));
  }
}
