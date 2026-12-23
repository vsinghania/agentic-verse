import type { Page, PageQuery } from '../lib/pagination.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { AttemptPage, AttemptView, RunCreate, RunView } from './run.types.js';

export interface RunServiceInterface {
  createRun(context: TenantIdentity, input: RunCreate, key: string): Promise<{ run: RunView; created: boolean }>;
  getRun(context: TenantIdentity, id: string): Promise<RunView>;
  listRuns(context: TenantIdentity, page: PageQuery): Promise<Page<RunView>>;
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
