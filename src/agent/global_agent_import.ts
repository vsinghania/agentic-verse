import { Id } from '../lib/id.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/app_error.js';
import type { AgentVersionSelection } from './agent_version_selection.js';
import type { AgentRecord, AgentVersion } from './agent.types.js';
import type { AgentRepositoryInterface } from './repositories/agent_repository_interface.js';
import { MAX_GRAPH_DEPTH, MAX_GRAPH_EDGES, MAX_GRAPH_NODES } from './agent.types.js';
import type { AgentConfig, AgentEdge, RegisteredSelector } from './agent.types.js';

interface ImportTarget {
  agent_id: string;
  version_id: string;
  ordinal: number;
}

// Reservation state belongs to one preview, pin or upgrade on a locked transaction.
export class GlobalAgentImport {
  private readonly imported = new Map<string, ImportTarget>();
  private readonly next_ordinals = new Map<string, number>();
  private edge_count = 0;

  constructor(
    private readonly repository: AgentRepositoryInterface,
    private readonly selection: AgentVersionSelection,
    private readonly tenant_id: string,
  ) {}

  async resolveGlobal(selector: RegisteredSelector): Promise<AgentVersion> {
    const local = await this.findLocalSelection(selector);
    if (local) {
      return local;
    }

    const source = await this.selectSource(selector);
    const target = await this.importVersion(source, 0);
    return this.selection.selectVersion(this.tenant_id, target.agent_id, target.ordinal);
  }

  async previewGlobal(selector: RegisteredSelector): Promise<AgentVersion> {
    const local = await this.findLocalSelection(selector);
    return local ?? this.selectSource(selector);
  }

  async upgradeAgent(agent: AgentRecord, ordinal: number): Promise<AgentVersion> {
    if (!agent.source_agent_id || agent.status !== 'active') {
      throw new ConflictError('Agent is not an active global import');
    }

    const platform_id = await this.selection.requirePlatformTenant();
    const source = await this.selection.selectVersion(platform_id, agent.source_agent_id, ordinal);
    const current = await this.selection.selectVersion(this.tenant_id, agent.id);
    const floor = await this.readUpgradeFloor(agent, current, platform_id);
    if (source.version <= floor) {
      throw new ConflictError('Choose a newer global version');
    }

    const target = await this.importVersion(source, 0);
    await this.repository.setDefaultVersion(this.tenant_id, agent.id, target.version_id);
    return this.selection.selectVersion(this.tenant_id, target.agent_id, target.ordinal);
  }

  private async findLocalSelection(selector: RegisteredSelector): Promise<AgentVersion | undefined> {
    const existing = await this.repository.findImportedAgent(this.tenant_id, selector.id);
    if (!existing) {
      return undefined;
    }
    if (selector.version === undefined) {
      return this.selection.selectVersion(this.tenant_id, existing.id);
    }

    const platform_id = await this.selection.requirePlatformTenant();
    const source = await this.repository.findVersion(platform_id, selector.id, selector.version);
    if (!source) {
      throw new NotFoundError();
    }
    const local = await this.repository.findImportedVersion(this.tenant_id, existing.id, source.id);
    if (!local) {
      throw new ConflictError('Upgrade the local agent to select this global version');
    }
    return this.selection.selectVersion(this.tenant_id, existing.id, local.version);
  }

  private async selectSource(selector: RegisteredSelector): Promise<AgentVersion> {
    const platform_id = await this.selection.requirePlatformTenant();
    return this.selection.selectVersion(platform_id, selector.id, selector.version);
  }

  private async readUpgradeFloor(agent: AgentRecord, current: AgentVersion, platform_id: string): Promise<number> {
    if (current.source_agent_version_id && agent.source_agent_id) {
      const source = await this.repository.findVersionById(
        platform_id, agent.source_agent_id, current.source_agent_version_id,
      );
      if (!source) {
        throw new Error('Missing imported agent provenance');
      }
      return source.version;
    }
    return this.repository.highestImportedSourceOrdinal(this.tenant_id, agent.id, platform_id);
  }

  private async importVersion(source: AgentVersion, depth: number): Promise<ImportTarget> {
    const pending = this.imported.get(source.id);
    if (pending) {
      return pending;
    }
    this.requireBounds(depth);

    const existing = await this.repository.findImportedAgent(this.tenant_id, source.agent_id);
    if (existing?.status === 'disabled') {
      throw new ConflictError('An imported agent dependency is disabled');
    }
    if (existing) {
      const stored = await this.repository.findImportedVersion(this.tenant_id, existing.id, source.id);
      if (stored) {
        return { agent_id: existing.id, version_id: stored.id, ordinal: stored.version };
      }
    }

    const target = await this.reserveTarget(source, existing);
    this.imported.set(source.id, target);
    const config = await this.remapConfig(source.config, source.tenant_id, depth);
    await this.repository.createVersion({
      id: target.version_id,
      tenant_id: this.tenant_id,
      agent_id: target.agent_id,
      version: target.ordinal,
      config,
      source_agent_version_id: source.id,
    });
    return target;
  }

  private async reserveTarget(source: AgentVersion, existing: AgentRecord | undefined): Promise<ImportTarget> {
    const version_id = Id.generate();
    if (existing) {
      const ordinal = this.next_ordinals.get(existing.id)
        ?? await this.repository.nextVersionOrdinal(this.tenant_id, existing.id);
      this.next_ordinals.set(existing.id, ordinal + 1);
      return { agent_id: existing.id, ordinal, version_id };
    }

    const agent = await this.selection.requireActiveAgent(source.tenant_id, source.agent_id);
    const local = await this.repository.createAgent({
      id: Id.generate(),
      tenant_id: this.tenant_id,
      name: agent.name,
      description: agent.description,
      source_agent_id: agent.id,
      default_version_id: version_id,
    });
    this.next_ordinals.set(local.id, 2);
    return { agent_id: local.id, ordinal: 1, version_id };
  }

  private async remapConfig(config: AgentConfig, platform_id: string, depth: number): Promise<AgentConfig> {
    this.requireBounds(depth);
    if (config.tools.length !== 0 || config.instruction_policy_ids.length !== 0) {
      throw new ValidationError('Global agent requires tenant-specific tools or instruction policies');
    }
    const edges: AgentEdge[] = [];
    for (const edge of config.edges) {
      this.edge_count++;
      this.requireBounds(depth);
      if (edge.agent.kind === 'inline') {
        const inline = await this.remapConfig(edge.agent.config, platform_id, depth + 1);
        edges.push({ ...edge, agent: { kind: 'inline', config: inline } });
        continue;
      }

      const source = await this.selection.selectVersion(platform_id, edge.agent.id, edge.agent.version);
      const target = await this.importVersion(source, depth + 1);
      edges.push({ ...edge, agent: {
        kind: 'registered', scope: 'local', id: target.agent_id, version: target.ordinal,
      } });
    }
    return { ...config, edges };
  }

  private requireBounds(depth: number): void {
    if (depth >= MAX_GRAPH_DEPTH || this.edge_count > MAX_GRAPH_EDGES || this.imported.size > MAX_GRAPH_NODES) {
      throw new ValidationError('Global dependency graph exceeds the configured bounds');
    }
  }
}
