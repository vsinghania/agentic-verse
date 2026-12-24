import type { InvocationRepositoryInterface } from './invocation_repository_interface.js';
import type { PinnedGraph } from '../../agent/agent.types.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { PageQuery } from '../../lib/pagination.js';
import type {
  AttemptIdentity, AttemptPage, AttemptView, BoundRun, RunDetail, RunEvent, RunError, RunEventType, RunRecord, RunView, TaskTerminalStatus,
} from '../run.types.js';

export type RunIdentity = { tenant_id: string; id: string };

export interface LockedRun extends RunIdentity {
  source: RunView['source'];
  status: RunView['status'];
  active_attempt_id: string | null;
  el_capitan_task_id: string | null;
  el_capitan_terminal_status: TaskTerminalStatus | null;
}

export interface NewRun extends RunIdentity {
  graph: PinnedGraph;
  input: JsonValue;
  subject_id: string | null;
  source: 'api' | 'el_capitan';
  el_capitan_task_id?: string | undefined;
  el_capitan_workflow_run_id?: string | undefined;
  idempotency_key?: string | undefined;
  request_hash?: string | undefined;
}

export interface RunRepositoryInterface {
  findRun(tenant_id: string, id: string): Promise<RunView | undefined>;
  findRunDetail(tenant_id: string, id: string): Promise<RunDetail | undefined>;
  findRunByKey(tenant_id: string, key: string): Promise<{ run: RunView; request_hash: string | null } | undefined>;
  findRunByTask(tenant_id: string, task_id: string): Promise<RunView | undefined>;
  listRuns(tenant_id: string, page: PageQuery): Promise<RunView[]>;
  listBoundRuns(tenant_ids: string[], after: string | undefined, limit: number): Promise<BoundRun[]>;
  lockRunState(tenant_id: string, id: string): Promise<LockedRun | undefined>;
  lockRun(tenant_id: string, id: string): Promise<RunRecord | undefined>;
  createRun(input: NewRun): Promise<RunView>;
  bindTask(run: RunIdentity, task_id: string): Promise<void>;
  recordTerminalObservation(run: LockedRun, status: TaskTerminalStatus): Promise<void>;
  startRun(run: RunIdentity, attempt_id: string): Promise<void>;
  retryRun(run: RunIdentity): Promise<void>;
  failRun(run: RunIdentity, error: RunError): Promise<void>;
  succeedRun(run: RunIdentity, output: JsonValue, final_node_id: string): Promise<void>;
  listEvents(tenant_id: string, id: string, after: bigint, limit: number): Promise<RunEvent[]>;
  appendRunEvent(
    run: RunIdentity,
    type: RunEventType,
    attempt_id?: string,
    error_code?: RunError['code'],
    payload?: JsonValue,
  ): Promise<void>;
}

export interface RunAttemptRepositoryInterface {
  readonly invocations: InvocationRepositoryInterface;
  listAttempts(tenant_id: string, run_id: string, page: AttemptPage): Promise<AttemptView[]>;
  findAttempt(run: RunIdentity, attempt_id: string): Promise<AttemptView | undefined>;
  findEngineAttempt(tenant_id: string, attempt_id: string): Promise<{ id: string } | undefined>;
  createAttempt(run: RunIdentity, identity: AttemptIdentity, ordinal: number): Promise<AttemptView | undefined>;
  finishAttempt(
    run: RunIdentity,
    attempt_id: string,
    outcome: { status: 'SUCCEEDED'; usage?: JsonValue } | { status: 'FAILED'; error: RunError } | { status: 'ABANDONED' },
  ): Promise<void>;
  appendRawEvent(
    run: RunIdentity,
    attempt_id: string,
    event: { runtime: 'openai_agents' | 'codex'; event_type: string; payload: JsonValue },
  ): Promise<boolean>;
}
