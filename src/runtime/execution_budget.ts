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
  reserved_input: number;
  reserved_output: number;
  uncertain: boolean;
}

export interface ModelReservation {
  input_tokens: number;
  output_tokens: number;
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
        reserved_input: 0,
        reserved_output: 0,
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
          const input = row.input;
          const estimate = input && typeof input === 'object' && !Array.isArray(input)
            ? input.estimated_input_tokens
            : undefined;
          this.account(counter, row.usage, typeof estimate === 'number' ? estimate : 0);
        }
      }
    }
  }

  reserve(node_id: string, kind: 'agent' | 'tool'): void {
    const scope = this.checkCapacity(node_id, kind);
    for (const node of scope) {
      this.counter(node)[kind]++;
    }
  }

  // Check every ancestor before mutating any counter. Siblings share these reservations before the first await.
  reserveModel(node_id: string, input_tokens: number): ModelReservation {
    const scope = this.checkCapacity(node_id, 'model');
    let output_tokens = 4096;
    for (const node of scope) {
      const counter = this.counter(node);
      const limits = node.limits;
      const pending_input = counter.reserved_input + input_tokens;
      const remaining_input = (limits.max_input_tokens ?? 128_000) - counter.input_tokens - pending_input;
      const remaining_total = (limits.max_total_tokens ?? 160_000) - counter.total_tokens -
        pending_input - counter.reserved_output;
      output_tokens = Math.min(
        output_tokens,
        (limits.max_output_tokens ?? 32_768) - counter.output_tokens - counter.reserved_output,
        remaining_total,
      );
      if (counter.uncertain || remaining_input < 0 || output_tokens <= 0) {
        this.exceed(node);
      }
    }
    for (const node of scope) {
      const counter = this.counter(node);
      counter.model++;
      counter.reserved_input += input_tokens;
      counter.reserved_output += output_tokens;
    }
    return { input_tokens, output_tokens };
  }

  finishModel(node_id: string, reserved: ModelReservation, usage: Usage | null) {
    const scope = this.scope(node_id);
    for (const node of scope) {
      const counter = this.counter(node);
      counter.reserved_input -= reserved.input_tokens;
      counter.reserved_output -= reserved.output_tokens;
      this.account(counter, usage, reserved.input_tokens);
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

  private checkCapacity(node_id: string, kind: InvocationKind): PinnedNode[] {
    this.checkRoot();
    const scope = this.scope(node_id);
    for (const node of scope) {
      const maximum = {
        agent: node.limits.max_agent_invocations ?? 32,
        model: node.limits.max_model_invocations ?? 64,
        tool: node.limits.max_tool_invocations ?? 64,
      };
      if (this.counter(node)[kind] >= maximum[kind]) {
        this.exceed(node);
      }
    }
    return scope;
  }

  private account(counter: Counters, usage: Usage | null, estimated_input: number) {
    if (!usage) {
      // Interrupted calls consume a conservative allowance. This is budget accounting, never reported usage.
      const input = Math.max(32_768, estimated_input);
      counter.input_tokens += input;
      counter.output_tokens += 4096;
      counter.total_tokens += input + 4096;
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
