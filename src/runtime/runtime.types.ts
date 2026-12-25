import type { AgentRuntime, PinnedGraph } from '../agent/agent.types.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { InvocationRecorder } from './invocation_interface.js';
import type { JsonValue } from '../lib/json.types.js';

export interface CommittedTurn {
  input: JsonValue;
  context: JsonValue;
  output: JsonValue;
}

export interface RuntimeRequest {
  graph: PinnedGraph;
  history?: CommittedTurn[];
  entry_node_id: string;
  input: JsonValue;
}

export interface RuntimeCounters {
  input_tokens?: number | undefined;
  output_tokens?: number | undefined;
  total_tokens?: number | undefined;
}

export interface RuntimeObservation {
  event_type: string;
  counters: RuntimeCounters;
}

export interface RuntimeExecutionContext {
  tenant_id: string;
  tenant: TenantIdentity;
  subject_id: string | null;
  run_id: string;
  attempt_id: string;
  execution_signal: AbortSignal;
  attempt_number: number;
  recorder: InvocationRecorder;
  recordNativeEvent(event: RuntimeObservation): Promise<void>;
}

export interface RuntimeResult {
  runtime_context?: JsonValue | undefined;
  output: JsonValue;
  final_node_id: string;
  streamed?: boolean | undefined;
  usage?: RuntimeCounters | undefined;
}

export type RuntimeKind = AgentRuntime['kind'];
