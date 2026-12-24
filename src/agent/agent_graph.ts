import { ValidationError } from '../lib/app_error.js';
import type { AgentGraphReferences } from './repositories/agent_repository_interface.js';
import type { AgentVersion } from './agent.types.js';
import { MAX_GRAPH_DEPTH, MAX_GRAPH_EDGES, MAX_GRAPH_NODES, MAX_PINNED_BYTES } from './agent.types.js';
import type { AgentConfig, AgentSelector, EdgeKind, PinnedGraph, PinnedNode, RegisteredSelector } from './agent.types.js';

interface ActiveNode {
  node_id: string;
  version_id: string | null;
  runtime: AgentConfig['runtime']['kind'];
  arrived_by: EdgeKind | undefined;
}

// A graph traversal owns its path, pin budget and policy reads for one resolution.
export class AgentGraph {
  private readonly graph: PinnedGraph = { entry_node_id: 'root', nodes: [], edges: [] };
  private readonly active_path: ActiveNode[] = [];
  private readonly policy_cache = new Map<string, { id: string; instructions: string }>();
  private snapshot_bytes = 0;

  constructor(
    private readonly references: AgentGraphReferences,
    private readonly tenant_id: string,
    private readonly platform_id: string | undefined,
    private readonly selectRegistered: (selector: RegisteredSelector, tenant_id: string) => Promise<AgentVersion>,
  ) {}

  async resolve(selector: AgentSelector): Promise<PinnedGraph> {
    await this.visitNode(selector, this.graph.entry_node_id, this.tenant_id);
    if (Buffer.byteLength(JSON.stringify(this.graph)) > MAX_PINNED_BYTES) {
      throw new ValidationError('Pinned agent graph exceeds the byte limit');
    }
    return this.graph;
  }

  private async visitNode(
    selector: AgentSelector,
    node_id: string,
    owner_id: string,
    edge_kind?: EdgeKind,
  ): Promise<string> {
    const version = selector.kind === 'registered' ? await this.selectRegistered(selector, owner_id) : null;
    const config = selector.kind === 'inline' ? selector.config : version?.config;
    if (!config) {
      throw new Error('Missing selected agent configuration');
    }
    const tenant_id = version?.tenant_id ?? owner_id;
    this.validateHandoff(config.runtime.kind, edge_kind);
    const cycle_node = version && this.findCycleTarget(version.id, edge_kind);
    if (cycle_node) {
      return cycle_node;
    }
    if (this.active_path.length >= MAX_GRAPH_DEPTH || this.graph.nodes.length >= MAX_GRAPH_NODES) {
      throw new ValidationError('Agent graph exceeds the depth or node limit');
    }

    const node = await this.pinNode(tenant_id, node_id, config, version);
    this.graph.nodes.push(node);
    this.active_path.push({
      node_id,
      version_id: node.agent_version_id,
      runtime: config.runtime.kind,
      arrived_by: edge_kind,
    });
    for (const edge of config.edges) {
      if (this.graph.edges.length >= MAX_GRAPH_EDGES) {
        throw new ValidationError('Agent graph exceeds the edge limit');
      }
      const reference = {
        from_node_id: node_id,
        to_node_id: `${node_id}/${edge.placement}`,
        kind: edge.kind,
        placement: edge.placement,
        description: edge.description,
      };
      this.graph.edges.push(reference);
      reference.to_node_id = await this.visitNode(edge.agent, reference.to_node_id, tenant_id, edge.kind);
    }
    this.active_path.pop();
    return node_id;
  }

  private validateHandoff(runtime: AgentConfig['runtime']['kind'], edge_kind: EdgeKind | undefined): void {
    const parent = this.active_path.at(-1);
    if (edge_kind === 'handoff' && parent && parent.runtime !== runtime) {
      throw new ValidationError('Cross-runtime handoff is unsupported');
    }
  }

  private findCycleTarget(version_id: string, edge_kind: EdgeKind | undefined): string | undefined {
    const ancestor_index = this.active_path.findIndex((node) => node.version_id === version_id);
    const ancestor = this.active_path[ancestor_index];
    if (!ancestor) {
      return undefined;
    }
    const segment = this.active_path.slice(ancestor_index + 1);
    if (edge_kind !== 'handoff' || segment.some((node) => node.arrived_by !== 'handoff' || !node.version_id) ||
        ancestor.runtime !== 'openai_agents') {
      throw new ValidationError('Unsupported cyclic agent collaboration');
    }
    return ancestor.node_id;
  }

  private async pinNode(
    tenant_id: string,
    node_id: string,
    config: AgentConfig,
    version: AgentVersion | null,
  ): Promise<PinnedNode> {
    if (tenant_id === this.platform_id && (config.tools.length > 0 || config.instruction_policy_ids.length > 0)) {
      throw new ValidationError('Global definitions must use portable tool and instruction configuration');
    }

    await this.validateTools(tenant_id, config);
    const instruction_policies = await this.resolveInstructions(tenant_id, config.instruction_policy_ids);
    const node = {
      node_id,
      agent_id: version?.agent_id ?? null,
      agent_version_id: version?.id ?? null,
      version: version?.version ?? null,
      runtime: config.runtime,
      instructions: config.instructions,
      tools: config.tools,
      limits: config.limits,
      output_schema: config.output_schema,
      instruction_policies,
    };
    this.snapshot_bytes += Buffer.byteLength(JSON.stringify(node));
    if (this.snapshot_bytes > MAX_PINNED_BYTES) {
      throw new ValidationError('Pinned agent graph exceeds the byte limit');
    }
    return node;
  }

  private async validateTools(tenant_id: string, config: AgentConfig): Promise<void> {
    if (config.tools.length === 0) {
      return;
    }
    const tools = await this.references.tools.findToolIds(tenant_id, config.tools.map((tool) => tool.tool_id));
    if (tools.length !== config.tools.length) {
      throw new ValidationError('An agent tool is outside this tenant or does not exist');
    }
  }

  private async resolveInstructions(tenant_id: string, ids: string[]) {
    if (ids.length === 0) {
      return [];
    }
    const unresolved = ids.filter((id) => !this.policy_cache.has(`${tenant_id}/${id}`));
    if (unresolved.length > 0) {
      const rows = await this.references.policies.findEnabledText(tenant_id, unresolved);
      for (const row of rows) {
        this.policy_cache.set(`${tenant_id}/${row.id}`, row);
      }
    }
    const policies: PinnedNode['instruction_policies'] = [];
    for (const id of ids) {
      const policy = this.policy_cache.get(`${tenant_id}/${id}`);
      if (!policy) {
        throw new ValidationError('An instruction policy is missing or unavailable');
      }
      policies.push(policy);
    }
    return policies;
  }
}
