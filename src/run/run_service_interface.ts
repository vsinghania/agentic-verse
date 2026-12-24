import type { Page, PageQuery } from '../lib/pagination.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { InvocationKind } from '../runtime/invocation.types.js';
import type { AttemptPage, AttemptView, InvocationView, RunCreate, RunDetail, RunEvent, RunView } from './run.types.js';

export interface RunServiceInterface {
  createRun(context: TenantIdentity, input: RunCreate, key: string): Promise<{ run: RunView; created: boolean }>;
  getRun(context: TenantIdentity, id: string): Promise<RunDetail>;
  listRuns(context: TenantIdentity, page: PageQuery): Promise<Page<RunView>>;
  listInvocations(
    context: TenantIdentity,
    id: string,
    kind: InvocationKind,
    page: PageQuery,
  ): Promise<Page<InvocationView>>;
  readEvents(context: TenantIdentity, id: string, after: bigint): Promise<{ events: RunEvent[]; terminal: boolean }>;
  listAttempts(context: TenantIdentity, id: string, page: AttemptPage): Promise<Page<AttemptView, number>>;
}

export interface ExternalRunAdmission {
  admitExternalRun(
    context: TenantIdentity,
    input: RunCreate,
    task_id: string,
    workflow_run_id: string | undefined,
  ): Promise<RunView>;
}
