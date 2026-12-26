import type { PinnedGraph } from '../../agent/agent.types.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { LockedSession, SessionView } from '../../session/session.types.js';
import type { PageQuery } from '../../lib/pagination.js';
import type {
  AttemptIdentity, AttemptOutcome, AttemptPage, AttemptView, BoundRun, RawEventBatch, RunDetail, RunEvent, RunError, RunEventType, RunRecord,
  RunView, TaskTerminalStatus,
} from '../run.types.js';

export type RunIdentity = { tenant_id: string; id: string };

export interface LockedRun extends RunIdentity {
  session: LockedSession | undefined;
  entry_node_id: string | null;
  source: RunView['source'];
  status: RunView['status'];
  active_attempt_id: string | null;
  el_capitan_task_id: string | null;
  el_capitan_terminal_status: TaskTerminalStatus | null;
}

interface NewRunFields extends RunIdentity {
  input: JsonValue;
  subject_id: string | null;
  source: 'api' | 'el_capitan';
  el_capitan_task_id?: string | undefined;
  el_capitan_workflow_run_id?: string | undefined;
  idempotency_key?: string | undefined;
  request_hash?: string | undefined;
}

export type NewRun = NewRunFields & (
  | { graph: PinnedGraph; session_id?: never; session_sequence?: never }
  | { graph?: never; session_id: string; session_sequence: bigint }
);

export interface RunRepositoryInterface {
  findRun(tenant_id: string, id: string): Promise<RunView | undefined>;
  findRunDetail(tenant_id: string, id: string): Promise<RunDetail | undefined>;
  findRunByKey(tenant_id: string, key: string): Promise<{ run: RunView; request_hash: string | null } | undefined>;
  findRunByTask(tenant_id: string, task_id: string): Promise<{ run: RunView; input: JsonValue } | undefined>;
  listRuns(tenant_id: string, page: PageQuery): Promise<RunView[]>;
  listSessionRuns(tenant_id: string, session: SessionView, page: PageQuery): Promise<RunDetail[]>;
  listEligibleApiRuns(tenant_id: string, after: string | undefined, limit: number): Promise<RunIdentity[]>;
  findQueueHead(tenant_id: string, session_id: string): Promise<string | undefined>;
  setEntryNode(run: LockedRun, entry_node_id: string): Promise<void>;
  listPriorTurns(tenant_id: string, session_id: string, after: bigint, before: bigint): Promise<{
    sequence: bigint;
    status: RunView['status'];
    input: unknown;
    overflow: boolean;
    context: unknown;
    output: unknown;
  }[]>;
  listBoundRuns(tenant_ids: string[], after: string | undefined, limit: number): Promise<BoundRun[]>;
  /** Locks the owning session first, then the run, without loading its graph or history. */
  lockRunState(tenant_id: string, id: string): Promise<LockedRun | undefined>;
  readExecutionRun(run: LockedRun): Promise<RunRecord>;
  createRun(input: NewRun): Promise<RunView>;
  bindTask(run: RunIdentity, task_id: string): Promise<void>;
  recordTerminalObservation(run: LockedRun, status: TaskTerminalStatus): Promise<void>;
  startRun(run: RunIdentity, attempt_id: string): Promise<void>;
  retryRun(run: RunIdentity): Promise<void>;
  failRun(run: RunIdentity, error: RunError): Promise<void>;
  succeedRun(run: RunIdentity, output: JsonValue, final_node_id: string, runtime_context?: JsonValue): Promise<void>;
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
  listAttempts(tenant_id: string, run_id: string, page: AttemptPage): Promise<AttemptView[]>;
  findAttempt(run: RunIdentity, attempt_id: string): Promise<AttemptView | undefined>;
  findEngineAttempt(tenant_id: string, attempt_id: string): Promise<{ id: string } | undefined>;
  createAttempt(run: RunIdentity, identity: AttemptIdentity, ordinal: number): Promise<AttemptView | undefined>;
  /** Requires the attempt to be running. */
  finishAttempt(run: RunIdentity, attempt_id: string, outcome: AttemptOutcome): Promise<void>;
  /**
   * Requires the attempt to be running. Retains the first 256 events of an attempt across all batches and drops
   * the rest without advancing the sequence.
   */
  appendRawEvents(run: RunIdentity, attempt_id: string, batch: RawEventBatch): Promise<void>;
}
