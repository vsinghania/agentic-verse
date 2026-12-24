import type { PinnedGraph, PinnedNode } from '../agent/agent.types.js';
import type { Invocation, InvocationKind, Usage } from './invocation.types.js';
import { PermanentRuntimeError } from './runtime_error.js';

export class LocalLimitExceeded extends Error {}

interface Counters {
  agent: number;
  model: number;
  tool: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  reserved_tokens: number;
  uncertain: boolean;
}

export class ExecutionBudget {
  private readonly counters = new Map<string, Counters>();
  private readonly scopes = new Map<string, PinnedNode[]>();
  private exhausted = false;

  constructor(graph: PinnedGraph, history: Invocation[]) {
    for (const node of graph.nodes) {
      this.counters.set(node.node_id, {
        agent: 0,
        model: 0,
        tool: 0,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        reserved_tokens: 0,
        uncertain: false,
      });
      this.scopes.set(node.node_id, graph.nodes.filter((parent) =>
        parent.node_id === node.node_id || node.node_id.startsWith(parent.node_id + '/')
      ));
    }
    for (const row of history) {
      for (const node of this.scope(row.node_id)) {
        const counter = this.counter(node);
        counter[row.kind]++;
        if (row.kind === 'model') {
          this.account(counter, row.usage);
        }
      }
    }
  }

  // Reserve synchronously before the first await so sibling tools share the same capacity.
  reserve(node_id: string, kind: InvocationKind): number {
    this.checkRoot();
    const scope = this.scope(node_id);
    let output = 4096;
    for (const node of scope) {
      const counter = this.counter(node);
      const limits = node.limits;
      const maximum = {
        agent: limits.max_agent_invocations ?? 32,
        model: limits.max_model_invocations ?? 64,
        tool: limits.max_tool_invocations ?? 64,
      };
      if (counter[kind] >= maximum[kind]) {
        this.exceed(node);
      }
      if (kind === 'model') {
        output = Math.min(
          output,
          (limits.max_output_tokens ?? 32_768) - counter.output_tokens - counter.reserved_tokens,
          (limits.max_total_tokens ?? 160_000) - counter.total_tokens - counter.reserved_tokens,
        );
        if (counter.uncertain || counter.input_tokens >= (limits.max_input_tokens ?? 128_000) || output <= 0) {
          this.exceed(node);
        }
      }
    }
    for (const node of scope) {
      const counter = this.counter(node);
      counter[kind]++;
      if (kind === 'model') {
        counter.reserved_tokens += output;
      }
    }
    return output;
  }

  finishModel(node_id: string, reserved: number, usage: Usage | null) {
    const scope = this.scope(node_id);
    for (const node of scope) {
      const counter = this.counter(node);
      counter.reserved_tokens -= reserved;
      this.account(counter, usage);
    }
    for (const node of scope) {
      const counter = this.counter(node);
      const limits = node.limits;
      if (counter.input_tokens > (limits.max_input_tokens ?? 128_000) ||
          counter.output_tokens > (limits.max_output_tokens ?? 32_768) ||
          counter.total_tokens > (limits.max_total_tokens ?? 160_000)) {
        this.exceed(node);
      }
    }
  }

  checkRoot() {
    if (this.exhausted) {
      throw new PermanentRuntimeError('runtime_limit_exceeded');
    }
  }

  private account(counter: Counters, usage: Usage | null) {
    if (!usage) {
      // Interrupted calls consume a conservative allowance. This is budget accounting, never reported usage.
      counter.input_tokens += 32_768;
      counter.output_tokens += 4096;
      counter.total_tokens += 36_864;
      return;
    }
    if (usage.input_tokens === null || usage.output_tokens === null || usage.total_tokens === null) {
      counter.uncertain = true;
      return;
    }
    counter.input_tokens += usage.input_tokens;
    counter.output_tokens += usage.output_tokens;
    counter.total_tokens += usage.total_tokens;
  }

  private scope(node_id: string): PinnedNode[] {
    const scope = this.scopes.get(node_id);
    if (!scope?.length) {
      throw new PermanentRuntimeError('unsupported_graph');
    }
    return scope;
  }

  private counter(node: PinnedNode): Counters {
    const counter = this.counters.get(node.node_id);
    if (!counter) {
      throw new PermanentRuntimeError('unsupported_graph');
    }
    return counter;
  }

  private exceed(node: PinnedNode): never {
    if (node.node_id !== 'root') {
      throw new LocalLimitExceeded();
    }
    this.exhausted = true;
    throw new PermanentRuntimeError('runtime_limit_exceeded');
  }
}
