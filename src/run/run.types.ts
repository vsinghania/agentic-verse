import type { AgentRuntime, AgentSelector, PinnedGraph, VersionPage } from '../agent/agent.types.js';
import type { Invocation, RawEvent } from '../runtime/invocation.types.js';
import type { JsonValue } from '../lib/json.types.js';

export const RUN_STATUSES = ['QUEUED', 'RUNNING', 'RETRYING', 'SUCCEEDED', 'FAILED'] as const;
export const ATTEMPT_STATUSES = ['RUNNING', 'SUCCEEDED', 'FAILED', 'ABANDONED'] as const;
export const TASK_TERMINAL_STATUSES = ['succeeded', 'failed', 'skipped'] as const;
export const RUN_SOURCES = ['api', 'el_capitan'] as const;

export type RunStatus = typeof RUN_STATUSES[number];
export type AttemptStatus = typeof ATTEMPT_STATUSES[number];
export type TaskTerminalStatus = typeof TASK_TERMINAL_STATUSES[number];
export type TaskTerminalObservation = TaskTerminalStatus | 'task_timeout';
export type RunSource = typeof RUN_SOURCES[number];

export interface StandaloneRunCreate {
  agent: AgentSelector;
  subject_external_ref?: string | undefined;
  input: JsonValue;
}

export interface SessionRunCreate {
  session_id: string;
  input: JsonValue;
}

export type RunCreate = StandaloneRunCreate | SessionRunCreate;

export interface RunError {
  code: 'runtime_unavailable' | 'runtime_limit_exceeded' | 'unsupported_graph' | 'runtime_failed' | 'invalid_runtime_result' | 'dispatch_rejected' |
    'execution_exhausted' | 'execution_skipped' | 'task_timeout' | 'missing_local_result';
  message: string;
}

export interface RunView {
  id: string;
  subject_id: string | null;
  source: RunSource;
  status: RunStatus;
  session_id: string | null;
  session_sequence: string | null;
  entry_node_id: string | null;
  final_node_id: string | null;
  output: JsonValue;
  el_capitan_task_id: string | null;
  el_capitan_workflow_run_id: string | null;
  error: RunError | null;
  created_at: Date;
  updated_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

export interface RunDetail extends RunView {
  input: JsonValue;
  entry_agent_id: string | null;
  entry_agent_version_id: string | null;
  entry_agent_version: number | null;
  el_capitan_terminal_status: TaskTerminalStatus | null;
}

export interface RunRecord extends RunView {
  tenant_id: string;
  graph: PinnedGraph;
  entry_node_id: string;
  input: JsonValue;
  active_attempt_id: string | null;
  request_hash: string | null;
}

export type AttemptAdmission =
  | { kind: 'stored'; output: JsonValue }
  | { kind: 'admitted'; run: RunRecord; owner: AttemptOwner };

export interface AttemptView {
  id: string;
  attempt_number: number;
  el_capitan_attempt_id: string;
  fencing_token: bigint;
  worker_id: string;
  status: AttemptStatus;
  usage: JsonValue;
  error: RunError | null;
  started_at: Date;
  completed_at: Date | null;
}

export type AttemptOutcome =
  | { status: 'SUCCEEDED'; usage?: JsonValue }
  | { status: 'FAILED'; error: RunError }
  | { status: 'ABANDONED' };

export interface RawEventBatch {
  runtime: AgentRuntime['kind'];
  events: RawEvent[];
}

export interface AttemptIdentity {
  el_capitan_task_id: string;
  el_capitan_attempt_id: string;
  fencing_token: bigint;
  worker_id: string;
}

export interface AttemptOwner extends AttemptIdentity {
  tenant_id: string;
  run_id: string;
  local_attempt_id: string;
  attempt_number: number;
}

export type RunTaskInput = { kind: 'existing_run'; run_id: string } | ({ kind: 'agent' } & StandaloneRunCreate) |
  ({ kind: 'session' } & SessionRunCreate);
export type AttemptPage = VersionPage;
export type RunEventType = 'run.queued' | 'attempt.started' | 'attempt.failed' | 'attempt.abandoned' |
  'text.delta' | 'text.final' | `${'agent' | 'model' | 'tool'}.${'started' | 'completed' | 'failed' | 'unknown'}` |
  'attempt.succeeded' | 'run.succeeded' | 'run.failed';

export interface SubmissionPolicy {
  max_attempts: number;
  max_suspensions: number;
  attempt_timeout_ms: number;
  task_timeout_ms?: number;
  retry_base_ms: number;
  retry_cap_ms: number;
}

export type InvocationView =
  | Exclude<Invocation, { kind: 'tool' }>
  | Omit<Extract<Invocation, { kind: 'tool' }>, 'binding_hash'>;

export interface RunEvent {
  sequence: string;
  event_type: string;
  attempt_id: string | null;
  payload: JsonValue;
}

export interface DispatchReservation {
  policy: SubmissionPolicy;
  id: string;
  tenant_id: string;
  run_id: string;
  reservation_id: string;
  prepared_count: number;
}

export interface BoundRun {
  source: RunSource;
  session_id: string | null;
  id: string;
  tenant_id: string;
  el_capitan_task_id: string;
  status: RunStatus;
  active_attempt_id: string | null;
}
