import type {
  DefinitionReference, JsonSchema, RegisterTaskDefinitionRequest, TaskDefinitionPolicy, TaskDefinitionVersion,
  TaskDefinitionClientInterface,
} from 'el-capitan-sdk';
import { z } from 'zod';

import { JsonData } from '../../lib/json_data.js';
import { run_task_contract } from '../../run/run.schemas.js';

export class ExecuteDefinition {
  static readonly reference = { scope: 'tenant', name: 'agenticverse.execute', version: 1n } as const satisfies DefinitionReference;

  static readonly policy: Readonly<TaskDefinitionPolicy> = Object.freeze({
    max_attempts: 3,
    max_suspensions: 0,
    attempt_timeout_ms: 30_000,
    retry_base_ms: 250,
    retry_cap_ms: 2000,
  });

  static async provision(client: TaskDefinitionClientInterface): Promise<TaskDefinitionVersion> {
    const registered = await client.register(this.registration());
    if (registered.version.version !== this.reference.version) {
      throw new Error('El Capitan execute definition registration did not return version 1');
    }
    return this.verify(client, registered.version.id, registered.version.content_hash);
  }

  static async verify(
    client: TaskDefinitionClientInterface,
    expected_id: string,
    expected_hash: string,
    signal?: AbortSignal,
  ) {
    const version = await client.getVersion(
      this.reference.name, this.reference.version, { scope: this.reference.scope }, signal ? { signal } : undefined,
    );
    const expected = this.registration();
    if (version.id !== expected_id || version.content_hash !== expected_hash || version.name !== this.reference.name ||
        version.scope !== this.reference.scope || version.version !== this.reference.version ||
        version.checkpoint_schema !== undefined || version.suspension !== undefined ||
        !this.matchesJson(version.input_schema, expected.input_schema) ||
        !this.matchesJson(version.output_schema, expected.output_schema) ||
        !this.matchesJson(version.default_execution_policy, this.policy)) {
      throw new Error('El Capitan execute definition does not match the configured tenant and contract');
    }
    return version;
  }

  static matchesReference(reference: DefinitionReference): boolean {
    return reference.scope === this.reference.scope && reference.name === this.reference.name &&
      reference.version === this.reference.version;
  }

  private static registration(): RegisterTaskDefinitionRequest {
    const schema = z.toJSONSchema(run_task_contract, {
      io: 'input',
      cycles: 'ref',
      unrepresentable: 'any',
    });
    // Materialize JSON data before handing the schema to the SDK exact serializer.
    const input: unknown = JSON.parse(JSON.stringify(schema));
    if (!JsonData.isBounded(input, 16 * 1024) || input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Invalid execute input schema');
    }
    const output: JsonSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['run_id', 'output'],
      properties: { run_id: { type: 'string', format: 'uuid' }, output: {} },
    };
    return {
      idempotency_key: 'agenticverse.execute:v1',
      name: this.reference.name,
      input_schema: input,
      output_schema: output,
      default_execution_policy: this.policy,
    };
  }

  private static matchesJson(actual: unknown, expected: unknown): boolean {
    return JsonData.isBounded(actual, 16 * 1024) && JsonData.isBounded(expected, 16 * 1024) &&
      JsonData.canonical(actual) === JsonData.canonical(expected);
  }
}
