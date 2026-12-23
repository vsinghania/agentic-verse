import { z } from 'zod';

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

const agent_limits = z.strictObject({
  max_turns: z.int().min(1).max(128).optional(),
  timeout_ms: z.int().min(100).max(360_000).optional(),
}) satisfies z.ZodType<AgentLimits>;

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
  edges: z.array(z.strictObject({
    placement: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/),
    kind: z.enum(['handoff', 'delegation']),
    agent: agent_selector_shape,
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
  })).min(1).max(64),
  edges: z.array(z.strictObject({
    from_node_id: node_id,
    to_node_id: node_id,
    kind: z.enum(['handoff', 'delegation']),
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
