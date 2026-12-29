import type { Page, PageQuery } from '../lib/pagination.js';
import type { IssuedOperatorKey, OperatorContext, OperatorKey, OperatorKeyInput } from './operator.types.js';

export interface OperatorAuthentication {
  authenticate(authorization: string | undefined): Promise<OperatorContext>;
}

/** Reached only through trusted database access. No HTTP route manages operator keys. */
export interface OperatorServiceInterface extends OperatorAuthentication {
  issueKey(input: OperatorKeyInput): Promise<IssuedOperatorKey>;
  listKeys(page: PageQuery): Promise<Page<OperatorKey>>;
  revokeKey(key_id: string): Promise<OperatorKey>;
}
