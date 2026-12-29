import { ApiKey } from '../lib/api_key.js';
import { NotFoundError, UnauthenticatedError, ValidationError } from '../lib/app_error.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import type { OperatorContext, OperatorKeyInput } from './operator.types.js';
import type { OperatorServiceInterface } from './operator_service_interface.js';
import type { OperatorApiKeyRepositoryInterface } from './repositories/operator_api_key_repository_interface.js';

export class OperatorService implements OperatorServiceInterface {
  private readonly operator_key = new ApiKey('avo');

  constructor(private readonly repository: OperatorApiKeyRepositoryInterface) {}

  async authenticate(authorization: string | undefined): Promise<OperatorContext> {
    const key_digest = this.operator_key.digestBearer(authorization);
    const context = key_digest && await this.repository.findActiveKey(key_digest);
    if (!context) {
      throw new UnauthenticatedError('Invalid or missing operator API key');
    }
    return context;
  }

  async issueKey(input: OperatorKeyInput) {
    const label = input.label.trim();
    if (label.length === 0 || label.length > 120) {
      throw new ValidationError('A key label needs 1 to 120 characters');
    }
    if (input.expires_at && input.expires_at.getTime() <= Date.now()) {
      throw new ValidationError('Key expiration must be in the future');
    }
    const { api_key, key_digest } = this.operator_key.generate();
    const key = await this.repository.issueKey({ label, expires_at: input.expires_at, key_digest });
    return { ...key, api_key };
  }

  async listKeys(page: PageQuery) {
    return Pagination.fromRows(await this.repository.listKeys(page), page.limit);
  }

  async revokeKey(key_id: string) {
    const revoked = await this.repository.revokeKey(key_id);
    if (!revoked) {
      throw new NotFoundError('Operator key not found');
    }
    return revoked;
  }
}
