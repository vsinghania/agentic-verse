import { APIError, RequestCancelledError } from 'el-capitan-sdk';
import type {
  DefinitionReference, JsonSchema, RegisterTaskDefinitionRequest, TaskDefinitionPolicy, TaskDefinitionVersion,
  TaskDefinitionClientInterface, WorkerTask,
} from 'el-capitan-sdk';
import { z } from 'zod';

import { JsonData } from '../../lib/json_data.js';
import { run_task_contract, session_task_contract } from '../../run/run.schemas.js';
import type { ElCapitanMappingSettings } from '../el_capitan.types.js';
import { MappingUnavailableError } from '../mapping_unavailable_error.js';
import { SessionAdmissionSuspension } from './session_admission_suspension.js';

export type AssignedDefinition = Pick<WorkerTask, 'definition' | 'definition_version_id'>;

export class AgentRunTaskDefinition {
  static readonly reference = { scope: 'tenant', name: 'agenticverse.execute', version: 1n } as const satisfies DefinitionReference;

  static readonly session_reference = { ...this.reference, version: 2n } as const;
  static readonly policy: Readonly<TaskDefinitionPolicy> = Object.freeze({
    max_attempts: 3,
    max_suspensions: 0,
    attempt_timeout_ms: 30_000,
    retry_base_ms: 250,
    retry_cap_ms: 2000,
  });

  /** Registers the exact contract, or finds the version an earlier call registered. Never changes an existing version. */
  static async provision(
    client: TaskDefinitionClientInterface,
    version: 1n | 2n = 1n,
    signal?: AbortSignal,
  ): Promise<TaskDefinitionVersion> {
    const registered = await this.register(client, version, signal);
    return this.verify(client, registered.id, registered.content_hash, signal, version);
  }

  private static async register(client: TaskDefinitionClientInterface, version: 1n | 2n, signal: AbortSignal | undefined) {
    try {
      const registered = await client.register(this.registration(version), signal ? { signal } : undefined);
      if (registered.version.version === version) {
        return registered.version;
      }
    } catch (error) {
      // The tenant already used this key for another contract, which no retry can replace.
      if (error instanceof APIError && error.status === 409) {
        throw new MappingUnavailableError('definition_mismatch', { cause: error });
      }
      throw error;
    }
    throw new MappingUnavailableError('definition_mismatch');
  }

  /** Verifies v1, and v2 when the mapping configures sessions. */
  static async verifyMapping(
    client: TaskDefinitionClientInterface,
    mapping: ElCapitanMappingSettings,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.verify(client, mapping.definition_version_id, mapping.content_hash, signal);
      const session = mapping.session_definition;
      if (session) {
        await this.verify(client, session.definition_version_id, session.content_hash, signal, 2n);
      }
    } catch (error) {
      // Surface the caller's own reason, so the process can tell shutdown from a failed verification.
      if (error instanceof RequestCancelledError) {
        signal.throwIfAborted();
      }
      throw error;
    }
  }

  static async verify(
    client: TaskDefinitionClientInterface,
    expected_id: string,
    expected_hash: string,
    signal?: AbortSignal,
    ordinal: 1n | 2n = 1n,
  ) {
    const version = await client.getVersion(
      this.reference.name, ordinal, { scope: this.reference.scope }, signal ? { signal } : undefined,
    );
    const expected = this.registration(ordinal);
    if (version.id !== expected_id || version.content_hash !== expected_hash || version.name !== this.reference.name ||
        version.scope !== this.reference.scope || version.version !== ordinal ||
        !this.matchesJson(version.checkpoint_schema, expected.checkpoint_schema) ||
        !this.matchesJson(version.suspension, expected.suspension) ||
        !this.matchesJson(version.input_schema, expected.input_schema) ||
        !this.matchesJson(version.output_schema, expected.output_schema) ||
        !this.matchesJson(version.default_execution_policy, expected.default_execution_policy)) {
      throw new MappingUnavailableError('definition_mismatch');
    }
    return version;
  }

  /** Matches both the configured version ID and the exact reference. An unconfigured version never matches. */
  static matchesVersion(task: AssignedDefinition, version_id: string | undefined, ordinal: 1n | 2n): boolean {
    return task.definition_version_id === version_id && this.matchesReference(task.definition, ordinal);
  }

  static matchesReference(reference: DefinitionReference, ordinal: 1n | 2n = 1n): boolean {
    return reference.scope === this.reference.scope && reference.name === this.reference.name &&
      reference.version === ordinal;
  }

  private static registration(ordinal: 1n | 2n): RegisterTaskDefinitionRequest {
    const schema = z.toJSONSchema(ordinal === 1n ? run_task_contract : session_task_contract, {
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
      idempotency_key: `agenticverse.execute:v${ordinal}`,
      name: this.reference.name,
      input_schema: input,
      output_schema: output,
      default_execution_policy: ordinal === 1n ? this.policy : { ...this.policy, max_suspensions: 1 },
      ...(ordinal === 2n ? {
        checkpoint_schema: SessionAdmissionSuspension.schema,
        suspension: {
          request_schema: SessionAdmissionSuspension.schema,
          resume_input_schema: SessionAdmissionSuspension.schema,
        },
      } : {}),
    };
  }

  private static matchesJson(actual: unknown, expected: unknown): boolean {
    if (actual === undefined || expected === undefined) {
      return actual === expected;
    }
    return JsonData.isBounded(actual, 16 * 1024) && JsonData.isBounded(expected, 16 * 1024) &&
      JsonData.canonical(actual) === JsonData.canonical(expected);
  }
}
