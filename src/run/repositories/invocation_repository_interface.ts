import type { PageQuery } from '../../lib/pagination.js';
import type { Invocation, InvocationKind, InvocationOutcome, InvocationStart, StreamBatch } from '../../runtime/invocation.types.js';
import type { AttemptOwner } from '../run.types.js';
import type { RunIdentity } from './run_repository_interface.js';

export interface InvocationRepositoryInterface {
  markUnknown(run: RunIdentity, attempt_id: string): Promise<{ id: string; kind: InvocationKind }[]>;
  countStarts(run: RunIdentity): Promise<number>;
  list(run: RunIdentity, kind: InvocationKind, page: PageQuery): Promise<Invocation[]>;
  start(owner: AttemptOwner, id: string, input: InvocationStart): Promise<void>;
  finish(owner: AttemptOwner, kind: InvocationKind, id: string, result: InvocationOutcome): Promise<void>;
  appendRawBatch(owner: AttemptOwner, events: StreamBatch['events']): Promise<void>;
}
