import { z } from 'zod';

import { JsonData } from '../lib/json_data.js';
import { ValidationError } from '../lib/app_error.js';
import { MAX_GRAPH_DEPTH } from './agent.types.js';
import type {
  AgentConfig, AgentLimits, AgentRuntime, AgentSelector, PinnedGraph, RegisteredSelector, ToolPermission,
} from './agent.types.js';

const agent_runtime = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('openai_agents'),
    model: z.string().trim().min(1).max(120),
    temperature: z.number().min(0).max(2).optional(),
  }),
  z.strictObject({
    kind: z.literal('codex'),
    model: z.string().trim().min(1).max(120),
    reasoning_effort: z.enum(['low', 'medium', 'high']).optional(),
  }),
]) satisfies z.ZodType<AgentRuntime>;

const legacy_limits = z.strictObject({
  max_turns: z.int().min(1).max(128).optional(),
  timeout_ms: z.int().min(100).max(360_000).optional(),
}) satisfies z.ZodType<AgentLimits>;

const agent_limits = legacy_limits.extend({
  run_timeout_ms: z.int().min(100).max(3_600_000).optional(),
  attempt_timeout_ms: z.int().min(100).max(3_600_000).optional(),
  max_attempts: z.int().min(1).max(10).optional(),
  max_input_tokens: z.int().min(1).max(1_000_000).optional(),
  max_output_tokens: z.int().min(1).max(1_000_000).optional(),
  max_total_tokens: z.int().min(1).max(1_000_000).optional(),
  max_model_invocations: z.int().min(1).max(256).optional(),
  max_agent_invocations: z.int().min(1).max(128).optional(),
  max_tool_invocations: z.int().min(1).max(256).optional(),
}).refine((limits) => limits.timeout_ms === undefined || limits.attempt_timeout_ms === undefined);

const field_name = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name) && name !== 'prototype');
const description = z.string().trim().min(1).max(1024).optional();
const object_schema = z.strictObject({
  type: z.literal('object'),
  description,
  properties: z.record(field_name, z.record(z.string(), z.unknown())),
  required: z.array(field_name).max(100),
  additionalProperties: z.literal(false),
});

class OutputSchema {
  static isSupported(schema: z.output<typeof object_schema>): boolean {
    if (!JsonData.isBounded(schema, 8192, 12)) {
      return false;
    }
    const pending: unknown[] = [schema];
    let fields = 0;
    while (pending.length) {
      const current = pending.pop();
      const object = object_schema.safeParse(current);
      if (object.success) {
        const { properties, required } = object.data;
        const names = Object.keys(properties);
        fields += names.length;
        if (fields > 100 || !names.length || new Set(required).size !== names.length ||
            !names.every((name) => required.includes(name))) {
          return false;
        }
        pending.push(...Object.values(properties));
        continue;
      }
      const array = z.strictObject({
        type: z.literal('array'),
        description,
        items: z.record(z.string(), z.unknown()),
      }).safeParse(current);
      if (array.success) {
        pending.push(array.data.items);
        continue;
      }
      if (!z.strictObject({
        type: z.enum(['string', 'number', 'integer', 'boolean']),
        description,
      }).safeParse(current).success) {
        return false;
      }
    }
    return true;
  }
}

const output_schema = object_schema.refine(OutputSchema.isSupported);
const tool_permission = z.strictObject({ tool_id: z.uuid(), permission: z.literal('allow') }) satisfies z.ZodType<ToolPermission>;
export const version_number = z.int().positive().max(2_147_483_647);
const registered_selector = z.strictObject({
  kind: z.literal('registered'),
  scope: z.enum(['local', 'global']).default('local'),
  id: z.uuid(),
  version: version_number.optional(),
}) satisfies z.ZodType<RegisteredSelector>;

class ManifestValidation {
  static isWithinBounds(value: unknown): boolean {
    const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
    let entries = 0;
    while (pending.length > 0) {
      const item = pending.pop();
      if (!item || ++entries > 12_000 || item.depth > 3 * MAX_GRAPH_DEPTH) {
        return false;
      }
      if (item.value !== null && typeof item.value === 'object') {
        const children: unknown[] = Object.values(item.value);
        for (const child of children) {
          pending.push({ value: child, depth: item.depth + 1 });
        }
      }
    }
    return true;
  }

  static hasUniqueReferences(config: AgentConfig): boolean {
    const placements = new Set(config.edges.map((edge) => edge.placement));
    const tools = new Set(config.tools.map((tool) => tool.tool_id));
    const policies = new Set(config.instruction_policy_ids);
    return placements.size === config.edges.length &&
      tools.size === config.tools.length &&
      policies.size === config.instruction_policy_ids.length;
  }
}

export const agent_selector_shape: z.ZodType<AgentSelector> = z.lazy(() => z.discriminatedUnion('kind', [
  registered_selector,
  z.strictObject({ kind: z.literal('inline'), config: agent_config_shape }),
]));

const agent_config_shape: z.ZodType<AgentConfig> = z.strictObject({
  runtime: agent_runtime,
  instructions: z.string().max(32_768),
  tools: z.array(tool_permission).max(64).default([]),
  instruction_policy_ids: z.array(z.uuid()).max(16).default([]),
  limits: agent_limits.default({}),
  output_schema: output_schema.optional(),
  edges: z.array(z.strictObject({
    placement: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/),
    kind: z.enum(['handoff', 'delegation']),
    description,
    agent: agent_selector_shape,
  })).max(16).default([]),
}).refine(ManifestValidation.hasUniqueReferences);

// The registered execute v1 input schema is immutable across worker upgrades.
export const legacy_selector_shape: z.ZodType<AgentSelector> = z.lazy(() => z.discriminatedUnion('kind', [
  registered_selector,
  z.strictObject({ kind: z.literal('inline'), config: legacy_config_shape }),
]));

const legacy_config_shape: z.ZodType<AgentConfig> = z.strictObject({
  runtime: agent_runtime,
  instructions: z.string().max(32_768),
  tools: z.array(tool_permission).max(64).default([]),
  instruction_policy_ids: z.array(z.uuid()).max(16).default([]),
  limits: legacy_limits.default({}),
  edges: z.array(z.strictObject({
    placement: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/),
    kind: z.enum(['handoff', 'delegation']),
    agent: legacy_selector_shape,
  })).max(16).default([]),
}).refine(ManifestValidation.hasUniqueReferences);

const bounded_manifest = z.unknown().refine(ManifestValidation.isWithinBounds);
export const agent_config = bounded_manifest.pipe(agent_config_shape);
export const agent_selector = bounded_manifest.pipe(agent_selector_shape);

const node_id = z.string().regex(/^root(?:\/[A-Za-z0-9_-]{1,48}){0,15}$/);
const pinned_graph = z.strictObject({
  entry_node_id: node_id,
  nodes: z.array(z.strictObject({
    node_id: node_id,
    agent_id: z.uuid().nullable(),
    agent_version_id: z.uuid().nullable(),
    version: version_number.nullable(),
    runtime: agent_runtime,
    instructions: z.string().max(32_768),
    tools: z.array(tool_permission).max(64),
    instruction_policies: z.array(z.strictObject({
      id: z.uuid(),
      instructions: z.string().max(32_768),
    })).max(16),
    limits: agent_limits,
    output_schema: output_schema.optional(),
  })).min(1).max(64),
  edges: z.array(z.strictObject({
    from_node_id: node_id,
    to_node_id: node_id,
    kind: z.enum(['handoff', 'delegation']),
    description,
    placement: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/),
  })).max(192),
}).refine((graph) => {
  const ids = new Set(graph.nodes.map((node) => node.node_id));
  return ids.size === graph.nodes.length && ids.has(graph.entry_node_id) &&
    graph.edges.every((edge) => ids.has(edge.from_node_id) && ids.has(edge.to_node_id));
}) satisfies z.ZodType<PinnedGraph>;

export class AgentManifest {
  static decodePinnedGraph(input: unknown): PinnedGraph {
    const parsed = pinned_graph.safeParse(input);
    if (!parsed.success) {
      throw new Error('Invalid stored pinned graph', { cause: parsed.error });
    }
    return parsed.data;
  }

  static decodeSelector(input: unknown): AgentSelector {
    const parsed = agent_selector.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError();
    }
    return parsed.data;
  }

  static decodeStoredConfig(input: unknown): AgentConfig {
    const parsed = agent_config.safeParse(input);
    if (!parsed.success) {
      throw new Error('Invalid stored agent configuration', { cause: parsed.error });
    }
    // Validate stored data once, keeping normalization consistent with graph admission.
    return parsed.data;
  }
}
