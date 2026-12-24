import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';

import { version_number } from '../../agent/agent.schemas.js';
import { validateRequest } from '../../lib/decorators/validation_decorators.js';
import { run_create } from '../../run/run.schemas.js';
import type { InvocationKind } from '../../runtime/invocation.types.js';
import type { RunServiceInterface } from '../../run/run_service_interface.js';
import { page_query } from '../page.schemas.js';
import { id_params } from '../path.schemas.js';
import type { TenantResponse } from '../response.types.js';

type InvocationResponse = TenantResponse<{ params: z.output<typeof id_params>; query: z.output<typeof page_query> }>;

const event_headers = z.object({
  'last-event-id': z.string().regex(/^(0|[1-9][0-9]{0,18})$/).transform(BigInt)
    .refine((value) => value <= 9_223_372_036_854_775_807n).prefault('0'),
});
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
    router.get('/:id/events', this.streamEvents.bind(this));
    router.get('/:id/agent-invocations', this.listAgentInvocations.bind(this));
    router.get('/:id/tool-invocations', this.listToolInvocations.bind(this));
    router.get('/:id/model-invocations', this.listModelInvocations.bind(this));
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

  @validateRequest({ params: id_params, query: page_query })
  private async listAgentInvocations(_request: Request, response: InvocationResponse) {
    await this.listInvocations(response, 'agent');
  }

  @validateRequest({ params: id_params, query: page_query })
  private async listToolInvocations(_request: Request, response: InvocationResponse) {
    await this.listInvocations(response, 'tool');
  }

  @validateRequest({ params: id_params, query: page_query })
  private async listModelInvocations(_request: Request, response: InvocationResponse) {
    await this.listInvocations(response, 'model');
  }

  private async listInvocations(response: InvocationResponse, kind: InvocationKind) {
    const { params, query } = response.locals.validated;
    response.json(await this.runs.listInvocations(response.locals.tenant_context, params.id, kind, query));
  }

  @validateRequest({ params: id_params, headers: event_headers })
  private async streamEvents(
    _request: Request,
    response: TenantResponse<{ params: z.output<typeof id_params>; headers: z.output<typeof event_headers> }>,
  ) {
    const { params, headers } = response.locals.validated;
    const tenant = response.locals.tenant_context;
    let cursor = headers['last-event-id'];
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    try {
      let page = await this.runs.readEvents(tenant, params.id, cursor);
      if (signal.aborted || response.destroyed) {
        return;
      }
      response.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      let heartbeat = performance.now();
      while (!signal.aborted) {
        for (const event of page.events) {
          const frame = `id: ${event.sequence}\nevent: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`;
          await this.writeFrame(response, frame, signal);
          cursor = BigInt(event.sequence);
          if (event.event_type === 'run.succeeded' || event.event_type === 'run.failed') {
            return;
          }
        }
        if (!page.events.length) {
          if (page.terminal) {
            return;
          }
          if (performance.now() - heartbeat >= 10_000) {
            await this.writeFrame(response, ': heartbeat\n\n', signal);
            heartbeat = performance.now();
          }
          await delay(250, undefined, { signal });
        }
        page = await this.runs.readEvents(tenant, params.id, cursor);
      }
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    } finally {
      response.off('close', disconnect);
      if (response.headersSent && !response.destroyed) {
        response.end();
      }
    }
  }

  private async writeFrame(response: TenantResponse<unknown>, frame: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!response.write(frame)) {
      await once(response, 'drain', { signal });
    }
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
