import type { PageQuery } from '../../lib/pagination.js';
import type { OperatorContext, OperatorKey, OperatorKeyInput } from '../operator.types.js';

export interface NewOperatorKey extends OperatorKeyInput {
  key_digest: string;
}

export interface OperatorApiKeyRepositoryInterface {
  /** Finds a key that is neither expired nor revoked, by database time. */
  findActiveKey(key_digest: string): Promise<OperatorContext | undefined>;
  issueKey(key: NewOperatorKey): Promise<OperatorKey>;
  listKeys(page: PageQuery): Promise<OperatorKey[]>;
  /** Keeps the first revocation time when repeated. */
  revokeKey(key_id: string): Promise<OperatorKey | undefined>;
}
