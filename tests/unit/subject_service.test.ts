import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { SubjectRepositoryInterface } from '../../src/subject/repositories/subject_repository_interface.js';
import { SubjectService } from '../../src/subject/subject_service.js';
import type { SubjectRecord } from '../../src/subject/subject.types.js';
import type { TenantContext } from '../../src/tenant/tenant.types.js';

test('subject service uses a repository contract and passes the tenant and canonical reference', async () => {
  const context: TenantContext = { tenant_id: 'tenant', key_id: 'key', kind: 'customer' };
  const subject: SubjectRecord = {
    id: 'subject',
    tenant_id: context.tenant_id,
    external_ref: 'owner',
    status: 'active',
    created_at: new Date(0),
    updated_at: new Date(0),
  };
  const repository: SubjectRepositoryInterface = {
    async resolveSubject(tenant_id, external_ref) {
      assert.equal(tenant_id, context.tenant_id);
      assert.equal(external_ref, subject.external_ref);
      return subject;
    },
    async findSubject() {
      return undefined;
    },
  };
  const service = new SubjectService(repository);

  assert.equal(await service.resolveSubject(context, ' owner '), subject);
  await assert.rejects(service.requireActiveSubject(context, subject.id), { code: 'not_found' });
});
