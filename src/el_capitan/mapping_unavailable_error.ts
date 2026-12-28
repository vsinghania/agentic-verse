import { AppError } from '../lib/app_error.js';

export type MappingUnavailableReason =
  | 'authentication_rejected'
  | 'configuration_rejected'
  | 'definition_mismatch'
  | 'engine_unavailable';

const MESSAGES: Readonly<Record<MappingUnavailableReason, string>> = {
  authentication_rejected: 'El Capitan rejected the tenant API key',
  configuration_rejected: 'The El Capitan client rejected the mapping settings',
  definition_mismatch: 'El Capitan execute definition does not match the configured tenant and contract',
  engine_unavailable: 'El Capitan did not confirm the mapping',
};

/** One tenant's mapping cannot be used now. Other tenants are unaffected and a later attempt may succeed. */
export class MappingUnavailableError extends AppError {
  constructor(readonly reason: MappingUnavailableReason, options?: ErrorOptions) {
    super('upstream_unavailable', MESSAGES[reason], options);
  }
}
