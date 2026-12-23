import type { SubjectRecord } from '../subject.types.js';

export interface SubjectRepositoryInterface {
  resolveSubject(tenant_id: string, external_ref: string): Promise<SubjectRecord | undefined>;
  findSubject(tenant_id: string, subject_id: string): Promise<SubjectRecord | undefined>;
}
