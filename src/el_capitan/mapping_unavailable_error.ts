import { AppError } from '../lib/app_error.js';

export type MappingUnavailableReason =
  | 'authentication_rejected'
  | 'configuration_rejected'
  | 'definition_mismatch'
  | 'engine_unavailable'
  | 'identity_unsupported'
  | 'tenant_mismatch'
  | 'tenant_suspended';

const MESSAGES: Readonly<Record<MappingUnavailableReason, string>> = {
  authentication_rejected: 'El Capitan rejected the tenant API key',
  configuration_rejected: 'The El Capitan client rejected the mapping settings',
  definition_mismatch: 'El Capitan execute definition does not match the configured tenant and contract',
  engine_unavailable: 'El Capitan did not confirm the mapping',
  identity_unsupported: 'This El Capitan engine cannot identify the tenant of an API key. Upgrade it to v0.5.0',
  tenant_mismatch: 'The API key belongs to another El Capitan tenant',
  tenant_suspended: 'The El Capitan tenant is suspended',
};

/** Repeating the same request cannot fix these. The others can pass once El Capitan changes. */
const DEFINITIVE_REASONS: ReadonlySet<MappingUnavailableReason> = new Set([
  'authentication_rejected', 'configuration_rejected', 'definition_mismatch', 'tenant_mismatch',
]);

/** One tenant's mapping cannot be used now. Other tenants are unaffected and a later attempt may succeed. */
export class MappingUnavailableError extends AppError {
  constructor(readonly reason: MappingUnavailableReason, options?: ErrorOptions) {
    super(DEFINITIVE_REASONS.has(reason) ? 'conflict' : 'upstream_unavailable', MESSAGES[reason], options);
  }
}
