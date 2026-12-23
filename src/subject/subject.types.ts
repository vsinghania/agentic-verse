export const MAX_SUBJECT_EXTERNAL_REF_LENGTH = 256;

export interface SubjectRecord {
  id: string;
  tenant_id: string;
  external_ref: string;
  status: 'active' | 'disabled';
  created_at: Date;
  updated_at: Date;
}
