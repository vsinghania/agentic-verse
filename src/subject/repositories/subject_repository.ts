import { and, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { subjects } from './subject.schema.js';
import type { SubjectRepositoryInterface } from './subject_repository_interface.js';

export class SubjectRepository implements SubjectRepositoryInterface {
  constructor(private readonly db: NodePgDatabase) {}

  async resolveSubject(tenant_id: string, external_ref: string) {
    const [subject] = await this.db.insert(subjects).values({ tenant_id, external_ref })
      .onConflictDoUpdate({
        target: [subjects.tenant_id, subjects.external_ref],
        set: { external_ref },
      }).returning();
    return subject;
  }

  async findSubject(tenant_id: string, subject_id: string) {
    const [subject] = await this.db.select().from(subjects).where(and(
      eq(subjects.tenant_id, tenant_id),
      eq(subjects.id, subject_id),
    ));
    return subject;
  }
}
