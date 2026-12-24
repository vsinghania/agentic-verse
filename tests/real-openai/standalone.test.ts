import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { ExecutionRoles } from '../../src/bootstrap/execution_roles.js';
import { RegistryDependencies } from '../../src/bootstrap/registry_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { Config } from '../../src/platform/config/config.js';
import { RunAttemptService } from '../../src/run/run_attempt_service.js';
import { RunExecution } from '../../src/run/run_execution.js';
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
  const deps = new RunDependencies(database, new RegistryDependencies(database));
  const attempts = new RunAttemptService(database.transactions, deps.runs, deps.attempts);
  const runtime = new ExecutionRoles(database).createRuntime(Config.parse({ ...env, OPENAI_API_KEY: process.env.OPENAI_API_KEY }));
  const execution = new RunExecution(attempts, runtime);
  const result = await execution.executeRun(tenant.context, run.id, 'api', {
    worker_id: 'smoke',
    task_id: randomUUID(),
    attempt_id: randomUUID(),
    fencing_token: 1n,
  }, AbortSignal.timeout(30_000));
  assert.equal(result.output, 'OK');
});
