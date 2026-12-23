import assert from 'node:assert/strict';
import { test } from 'node:test';

import express, { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';

import { ValidationError } from '../../src/lib/app_error.js';
import { validateRequest } from '../../src/lib/decorators/validation_decorators.js';
import { Logging } from '../../src/platform/logging/logger.js';
import { App } from '../../src/web-server/app.js';
import { listenOnLoopback } from '../support/http_listener.js';

test('bound standard decorator validates each request surface once and preserves handler behavior', async (context) => {
  Logging.configure('silent');
  let parses = 0;
  const body = z.strictObject({
    value: z.string().trim().transform((value) => {
      parses++;
      return value.toUpperCase();
    }),
  });
  const query = z.strictObject({ count: z.coerce.number().default(4) });
  const params = z.object({ id: z.coerce.number() });
  type Parsed = { body: z.output<typeof body>; query: z.output<typeof query>; params: z.output<typeof params> };
  const failure = new Error('handler failure');
  let recorded_error: unknown;

  class Controller {
    calls = 0;

    @validateRequest({ body, query, params })
    async handle(request: Request, response: Response<unknown, { validated: Parsed }>) {
      this.calls++;
      const parsed = response.locals.validated;
      if (parsed.body.value === 'FAIL') {
        assert.equal(request.query.count, '7');
        throw failure;
      }
      return parsed;
    }
  }

  const controller = new Controller();
  const router = Router();
  router.use(express.json());
  router.post('/:id', async (request, response: Response<unknown, { validated: Parsed }>) => {
    response.json(await controller.handle(request, response));
  });
  router.use((error: unknown, _request: Request, _response: Response, next: NextFunction) => {
    recorded_error = error;
    next(error);
  });
  const base_url = await listenOnLoopback(context, App.create({ async checkReadiness() { return true; } }, router));
  const send = (body: unknown, suffix = '') => fetch(base_url + '/v1/6' + suffix, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const success = await send({ value: ' name ' });
  assert.deepEqual(await success.json(), { body: { value: 'NAME' }, query: { count: 4 }, params: { id: 6 } });
  const invalid = await send({ value: 123 });
  assert.equal(invalid.status, 400);
  assert.ok(recorded_error instanceof ValidationError);
  assert.deepEqual(await invalid.json(), { error: { code: 'invalid_input', message: 'Invalid request' } });
  const rejected = await send({ value: ' fail ' }, '?count=7');
  assert.equal(rejected.status, 500);
  assert.equal(recorded_error, failure);
  assert.deepEqual(await rejected.json(), { error: { code: 'internal_error', message: 'Internal server error' } });
  assert.equal(controller.calls, 2);
  assert.equal(parses, 2);
});
