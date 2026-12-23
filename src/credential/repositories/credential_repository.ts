import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';

import type { PageQuery } from '../../lib/pagination.js';
import { PostgresError } from '../../platform/database/postgres_error.js';
import type { CredentialBinding } from '../credential.types.js';
import { credentials } from './credential.schema.js';
import type { CredentialRepositoryInterface, EncryptedRotation, NewCredential } from './credential_repository_interface.js';

const metadata = {
  id: credentials.id,
  subject_id: credentials.subject_id,
  binding_key: credentials.binding_key,
  mechanism: credentials.mechanism,
  header_name: credentials.header_name,
  allowed_origin: credentials.allowed_origin,
  expires_at: credentials.expires_at,
  revoked_at: credentials.revoked_at,
  created_at: credentials.created_at,
  updated_at: credentials.updated_at,
};

export class CredentialRepository implements CredentialRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async createCredential(input: NewCredential) {
    try {
      const [created] = await this.connections.getConnection().insert(credentials).values(input).returning(metadata);
      if (!created) {
        throw new Error('Credential creation returned no row');
      }
      return created;
    } catch (error) {
      if (PostgresError.isConstraint(error, '23505', 'credentials_scope_binding_unique')) {
        return null;
      }
      throw error;
    }
  }

  async listCredentials(tenant_id: string, page: PageQuery) {
    return this.connections.getConnection().select(metadata).from(credentials).where(and(
      eq(credentials.tenant_id, tenant_id),
      page.after ? gt(credentials.id, page.after) : undefined,
    )).orderBy(credentials.id).limit(page.limit + 1);
  }

  async findMetadata(tenant_id: string, id: string) {
    const [result] = await this.connections.getConnection().select(metadata).from(credentials).where(and(
      eq(credentials.tenant_id, tenant_id), eq(credentials.id, id),
    ));
    return result;
  }

  async rotateCredential(tenant_id: string, id: string, input: EncryptedRotation) {
    const [result] = await this.connections.getConnection().update(credentials).set({ ...input, updated_at: sql`now()` })
      .where(and(eq(credentials.tenant_id, tenant_id), eq(credentials.id, id), isNull(credentials.revoked_at)))
      .returning(metadata);
    return result;
  }

  async revokeCredential(tenant_id: string, id: string) {
    const [result] = await this.connections.getConnection().update(credentials).set({
      revoked_at: sql`coalesce(${credentials.revoked_at}, now())`,
      updated_at: sql`coalesce(${credentials.revoked_at}, now())`,
    }).where(and(eq(credentials.tenant_id, tenant_id), eq(credentials.id, id))).returning(metadata);
    return result;
  }

  async findActiveBinding(tenant_id: string, binding: CredentialBinding, allowed_origin: string) {
    const identity = binding.scope === 'tenant'
      ? and(isNull(credentials.subject_id), eq(credentials.id, binding.credential_id))
      : and(eq(credentials.subject_id, binding.subject_id), eq(credentials.binding_key, binding.binding_key));
    const [result] = await this.connections.getConnection().select().from(credentials).where(and(
      eq(credentials.tenant_id, tenant_id),
      identity,
      eq(credentials.mechanism, binding.mechanism),
      eq(credentials.allowed_origin, allowed_origin),
      isNull(credentials.revoked_at),
      or(isNull(credentials.expires_at), gt(credentials.expires_at, sql`now()`)),
    ));
    return result;
  }
}
