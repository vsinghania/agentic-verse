import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { PageQuery } from '../../lib/pagination.js';
import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import { operator_api_keys } from './operator_api_key.schema.js';
import type { NewOperatorKey, OperatorApiKeyRepositoryInterface } from './operator_api_key_repository_interface.js';

const key_metadata = {
  id: operator_api_keys.id,
  label: operator_api_keys.label,
  expires_at: operator_api_keys.expires_at,
  revoked_at: operator_api_keys.revoked_at,
  created_at: operator_api_keys.created_at,
};

export class OperatorApiKeyRepository implements OperatorApiKeyRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async findActiveKey(key_digest: string) {
    const [key] = await this.connections.getConnection().select({ key_id: operator_api_keys.id }).from(operator_api_keys)
      .where(and(
        eq(operator_api_keys.key_digest, key_digest),
        isNull(operator_api_keys.revoked_at),
        or(isNull(operator_api_keys.expires_at), gt(operator_api_keys.expires_at, sql`now()`)),
      ));
    return key;
  }

  async issueKey(key: NewOperatorKey) {
    const [issued] = await this.connections.getConnection().insert(operator_api_keys).values(key).returning(key_metadata);
    if (!issued) {
      throw new Error('Operator key issuance returned no key');
    }
    return issued;
  }

  async listKeys(page: PageQuery) {
    return this.connections.getConnection().select(key_metadata).from(operator_api_keys)
      .where(page.after ? gt(operator_api_keys.id, page.after) : undefined)
      .orderBy(operator_api_keys.id).limit(page.limit + 1);
  }

  async revokeKey(key_id: string) {
    const [revoked] = await this.connections.getConnection().update(operator_api_keys)
      .set({ revoked_at: sql`coalesce(${operator_api_keys.revoked_at}, now())` })
      .where(eq(operator_api_keys.id, key_id)).returning(key_metadata);
    return revoked;
  }
}
