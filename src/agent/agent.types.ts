import { z } from 'zod';

import { page_query } from '../lib/pagination.js';

export const MAX_GRAPH_NODES = 64;
export const MAX_GRAPH_EDGES = 192;
export const MAX_GRAPH_DEPTH = 16;
export const MAX_PINNED_BYTES = 512 * 1024;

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
]);

const agent_limits = z.strictObject({
  max_turns: z.int().min(1).max(128).optional(),
  timeout_ms: z.int().min(100).max(360_000).optional(),
});

const tool_permission = z.strictObject({ tool_id: z.uuid(), permission: z.literal('allow') });
export const version_number = z.int().positive().max(2_147_483_647);
const registered_selector = z.strictObject({
  kind: z.literal('registered'),
  scope: z.enum(['local', 'global']).default('local'),
  id: z.uuid(),
  version: version_number.optional(),
});

export type RegisteredSelector = z.output<typeof registered_selector>;
export type AgentSelector = RegisteredSelector | { kind: 'inline'; config: AgentConfig };
export type EdgeKind = 'handoff' | 'delegation';

export interface AgentEdge {
  placement: string;
  kind: EdgeKind;
  agent: AgentSelector;
}

export interface AgentConfig {
  runtime: z.output<typeof agent_runtime>;
  instructions: string;
  tools: z.output<typeof tool_permission>[];
  instruction_policy_ids: string[];
  edges: AgentEdge[];
  limits: z.output<typeof agent_limits>;
}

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

const agent_selector_shape: z.ZodType<AgentSelector> = z.lazy(() => z.discriminatedUnion('kind', [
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

const metadata = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).nullable().default(null),
};
export const agent_create = z.strictObject({ ...metadata, config: agent_config });
export const agent_patch = z.strictObject({
  name: metadata.name.optional(),
  description: metadata.description.unwrap().optional(),
}).refine((value) => value.name !== undefined || value.description !== undefined);

export const version_page = page_query.omit({ after: true }).extend({
  after: z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(version_number).optional(),
});

export type AgentCreate = z.output<typeof agent_create>;
export type AgentPatch = z.output<typeof agent_patch>;
export type VersionPage = z.output<typeof version_page>;

export interface PinnedNode extends Omit<AgentConfig, 'edges' | 'instruction_policy_ids'> {
  node_id: string;
  agent_id: string | null;
  agent_version_id: string | null;
  version: number | null;
  instruction_policies: { id: string; instructions: string }[];
}

export interface PinnedGraph {
  entry_node_id: string;
  nodes: PinnedNode[];
  edges: { from_node_id: string; to_node_id: string; kind: EdgeKind; placement: string }[];
}
