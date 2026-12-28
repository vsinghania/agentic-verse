import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { Config } from '../../src/platform/config/config.js';
import { RunExecutor } from '../../src/run/run_executor.js';
import { setupControlPlane } from '../support/control_plane.js';

test('opt-in OpenAI Responses smoke run', { timeout: 45_000 }, async (context) => {
  assert.equal(process.env.OPENAI_SMOKE, '1');
  assert.ok(process.env.OPENAI_API_KEY);
  const { database, env, provision, request } = await setupControlPlane(context);
  const tenant = await provision('customer', 'Smoke');
  const run = await request('/v1/runs', 202, {
    api_key: tenant.api_key,
    headers: { 'idempotency-key': randomUUID() },
    body: {
      input: 'Return OK.',
      agent: {
        kind: 'inline',
        config: {
          runtime: { kind: 'openai_agents', model: process.env.OPENAI_SMOKE_MODEL ?? 'gpt-4.1-mini' },
          instructions: 'Respond with exactly OK.',
          limits: { max_turns: 1, max_model_invocations: 1, max_output_tokens: 64 },
        },
      },
    },
  });
  const deps = new RunDependencies(database, new ControlPlaneDependencies(database));
  const attempts = deps.run_attempt_service;
  const runtime_registry = new WorkerBootstrap(database, Config.parse({ ...env, OPENAI_API_KEY: process.env.OPENAI_API_KEY }))
    .createRuntimeRegistry();
  const execution = new RunExecutor(attempts, runtime_registry);
  const result = await execution.executeRun(tenant.context, run.id, 'api', {
    worker_id: 'smoke',
    el_capitan_task_id: randomUUID(),
    el_capitan_attempt_id: randomUUID(),
    fencing_token: 1n,
  }, AbortSignal.timeout(30_000));
  assert.equal(result.output, 'OK');
});
