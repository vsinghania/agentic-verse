import { z } from 'zod';

import { ServiceError } from '../lib/service_error.js';
import type { TenantContext } from '../tenant/types/tenant.types.js';
import type { SubjectRepository } from './repositories/subject_repository.js';

const external_ref_schema = z.string().trim().min(1).max(256);

export class SubjectService {
  constructor(private readonly repository: SubjectRepository) {}

  async resolveSubject(context: TenantContext, external_ref: string) {
    const validated = external_ref_schema.safeParse(external_ref);
    if (!validated.success) {
      throw new ServiceError('invalid_input');
    }
    const subject = await this.repository.resolveSubject(context.tenant_id, validated.data);
    if (!subject || subject.status !== 'active') {
      throw new ServiceError('forbidden', 'Subject is unavailable');
    }
    return subject;
  }

  async requireActiveSubject(context: TenantContext, subject_id: string) {
    const subject = await this.repository.findSubject(context.tenant_id, subject_id);
    if (!subject || subject.status !== 'active') {
      throw new ServiceError('not_found');
    }
    return subject;
  }
}
