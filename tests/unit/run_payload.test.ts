import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

import { ExactJson, LosslessNumber } from 'el-capitan-sdk';

import { JsonData } from '../../src/lib/json_data.js';
import { execution_json } from '../../src/lib/execution_json.schemas.js';
import { run_create, run_task_input } from '../../src/run/run.schemas.js';

test('the execute input keeps ordinary JSON numbers separate from SDK exact numeric values', () => {
  assert.deepEqual(execution_json.parse({ fractional: 0.125, items: [null, false, 12] }), {
    fractional: 0.125, items: [null, false, 12],
  });
  assert.equal(execution_json.safeParse(LosslessNumber.create('9007199254740993')).success, false);
  assert.equal(execution_json.safeParse([Number.MAX_SAFE_INTEGER + 1]).success, false);
  assert.equal(execution_json.safeParse(Number.POSITIVE_INFINITY).success, false);
  assert.equal(execution_json.safeParse(new Date()).success, false);
  assert.equal(execution_json.safeParse(undefined).success, false);
  assert.equal(execution_json.safeParse('x'.repeat(33 * 1024)).success, false);
  assert.equal(execution_json.safeParse('\u0000').success, false);
  assert.equal(ExactJson.stringify({ fencing_token: 9007199254740993n }), '{"fencing_token":9007199254740993}');
  assert.equal(JsonData.canonical({ b: 1, a: [2, 3] }), JsonData.canonical({ a: [2, 3], b: 1 }));
});

test('the execute payload normalizes selectors and rejects caller-supplied authority', () => {
  const run_id = '01954bfd-4089-79f8-9a47-0bd39ca77b31';
  assert.equal(run_task_input.safeParse({ kind: 'existing_run', run_id, tenant_id: run_id }).success, false);
  assert.deepEqual(run_task_input.parse({
    kind: 'agent',
    agent: { kind: 'registered', id: run_id },
    subject_external_ref: ' user-123 ',
    input: null,
  }), {
    kind: 'agent',
    agent: { kind: 'registered', id: run_id, scope: 'local' },
    subject_external_ref: 'user-123',
    input: null,
  });
});

test('session payloads require an explicit session and reject authority overrides', () => {
  const session_id = randomUUID();
  const body = { session_id, input: null };
  assert.deepEqual(run_create.parse(body), body);
  assert.deepEqual(run_task_input.parse({ kind: 'session', ...body }), { kind: 'session', ...body });
  for (const extra of [{ agent: {} }, { tenant_id: session_id }, { subject_external_ref: 'user' }, { sequence: 1 }]) {
    assert.equal(run_create.safeParse({ ...body, ...extra }).success, false);
    assert.equal(run_task_input.safeParse({ kind: 'session', ...body, ...extra }).success, false);
  }
});
