import type { TenantContext } from '../tenant/tenant.types.js';
import type { SubjectRecord } from './subject.types.js';

export interface SubjectServiceInterface {
  resolveSubject(context: TenantContext, external_ref: string): Promise<SubjectRecord>;
  requireActiveSubject(context: TenantContext, subject_id: string): Promise<SubjectRecord>;
}
