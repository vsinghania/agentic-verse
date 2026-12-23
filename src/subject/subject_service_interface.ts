import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { SubjectRecord } from './subject.types.js';

export interface SubjectServiceInterface {
  resolveSubject(context: TenantIdentity, external_ref: string): Promise<SubjectRecord>;
  requireActiveSubject(context: TenantIdentity, subject_id: string): Promise<SubjectRecord>;
}
