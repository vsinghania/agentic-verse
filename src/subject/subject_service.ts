import { ForbiddenError, NotFoundError, ValidationError } from '../lib/app_error.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { SubjectRepository } from './repositories/subject_repository.js';
import { MAX_SUBJECT_EXTERNAL_REF_LENGTH } from './subject.types.js';

export class SubjectService {
  constructor(private readonly repository: SubjectRepository) {}

  async resolveSubject(context: TenantContext, external_ref: string) {
    const canonical_ref = external_ref.trim();
    if (canonical_ref.length === 0 || canonical_ref.length > MAX_SUBJECT_EXTERNAL_REF_LENGTH) {
      throw new ValidationError();
    }
    const subject = await this.repository.resolveSubject(context.tenant_id, canonical_ref);
    if (!subject || subject.status !== 'active') {
      throw new ForbiddenError('Subject is unavailable');
    }
    return subject;
  }

  async requireActiveSubject(context: TenantContext, subject_id: string) {
    const subject = await this.repository.findSubject(context.tenant_id, subject_id);
    if (!subject || subject.status !== 'active') {
      throw new NotFoundError();
    }
    return subject;
  }
}
