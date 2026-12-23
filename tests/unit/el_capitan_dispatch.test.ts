import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { APIError } from 'el-capitan-sdk';
import type { TaskClientInterface } from 'el-capitan-sdk';

import { ElCapitanDispatch } from '../../src/el_capitan/adapters/el_capitan_dispatch.js';

test('only a definitive SDK idempotency conflict implies that the key belongs to different content', async () => {
  const run_id = randomUUID();
  const submitted: unknown[] = [];
  let failure: APIError;
  const tasks: TaskClientInterface = {
    async submit(input) {
      submitted.push(input);
      throw failure;
    },
    async get() { assert.fail('Unexpected task lookup'); },
    async list() { assert.fail('Unexpected task list'); },
    async listAttempts() { assert.fail('Unexpected attempt list'); },
  };
  const dispatch = new ElCapitanDispatch(tasks, 'definition-version');
  const cases = [
    [409, 'idempotency_conflict', false, 'idempotency_conflict'],
    [409, 'idempotency_conflict', true, 'unconfirmed'],
    [409, 'other_conflict', false, 'unconfirmed'],
    [422, 'invalid_input', false, 'rejected'],
    [422, 'invalid_input', true, 'unconfirmed'],
  ] as const;
  for (const [status, code, outcome_unknown, kind] of cases) {
    failure = new APIError(status, code, { attempts: 1, outcome_unknown });
    assert.deepEqual(await dispatch.submitRun(run_id, new AbortController().signal), {
      outcome: { kind }, error: failure,
    });
  }
  assert.equal(submitted.length, cases.length);
  for (const request of submitted) {
    assert.deepEqual(request, submitted[0]);
  }
  assert.deepEqual(submitted[0], {
    definition: { scope: 'tenant', name: 'agenticverse.execute', version: 1n },
    input: { kind: 'existing_run', run_id },
    idempotency_key: run_id,
    execution_policy: {
      max_attempts: 3, max_suspensions: 0, attempt_timeout_ms: 30_000, retry_base_ms: 250, retry_cap_ms: 2000,
    },
  });
});
