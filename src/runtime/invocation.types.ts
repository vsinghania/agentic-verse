import type { AgentRuntime } from '../agent/agent.types.js';
import type { JsonValue } from '../lib/json.types.js';
import type { RetrySafety } from '../tool/tool.types.js';

export type InvocationKind = 'agent' | 'model' | 'tool';

interface InvocationInput {
  node_id: string;
  parent_id: string | null;
  input: JsonValue;
}

export interface AgentStart extends InvocationInput {
  kind: 'agent';
  agent_id: string | null;
  agent_version_id: string | null;
  origin_tool_id: string | null;
}

export interface ToolStart extends InvocationInput {
  kind: 'tool';
  name: string;
  tool_id: string | null;
  server_id: string | null;
  call_id: string | null;
  retry_safety: RetrySafety;
  operation_id: string | null;
  retry_of: string | null;
  binding_hash: string | null;
}

export interface ModelStart extends InvocationInput {
  kind: 'model';
  model: string;
}

export type InvocationStart = AgentStart | ToolStart | ModelStart;

export interface Usage {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
}

export type Invocation = InvocationStart & {
  id: string;
  attempt_id: string;
  status: 'STARTED' | 'COMPLETED' | 'FAILED' | 'UNKNOWN';
  output: JsonValue;
  error: string | null;
  response_id: string | null;
  usage: Usage | null;
  started_at: Date;
  completed_at: Date | null;
};

export interface InvocationOutcome {
  status: 'COMPLETED' | 'FAILED' | 'UNKNOWN';
  output: JsonValue;
  error?: string;
  response_id?: string;
  usage?: Usage;
}

export interface RawEvent {
  event_type: string;
  payload: JsonValue;
}

export interface StreamBatch {
  runtime: AgentRuntime['kind'];
  model_id: string;
  events: RawEvent[];
  text: string;
}
