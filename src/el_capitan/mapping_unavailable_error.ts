import { AppError } from '../lib/app_error.js';

export type MappingUnavailableReason =
  | 'authentication_rejected'
  | 'broker_address_rejected'
  | 'broker_credentials_forbidden'
  | 'broker_credentials_mismatch'
  | 'broker_credentials_not_stored'
  | 'broker_credentials_pending'
  | 'broker_not_configured'
  | 'configuration_rejected'
  | 'definition_mismatch'
  | 'discovery_unsupported'
  | 'engine_unavailable'
  | 'tenant_mismatch'
  | 'tenant_suspended';

const MESSAGES: Readonly<Record<MappingUnavailableReason, string>> = {
  authentication_rejected: 'El Capitan rejected the tenant API key',
  broker_address_rejected: 'El Capitan returned a broker address that this deployment cannot use. Set WORKER_BROKER_URL in ' +
    'El Capitan to an AMQPS address. AMQP works only at loopback or in an opted-in local Compose deployment',
  broker_credentials_forbidden: 'The El Capitan API key cannot read broker credentials. Issue one with can_read_broker_credentials',
  broker_credentials_mismatch: 'El Capitan returned broker credentials for another tenant',
  broker_credentials_not_stored: 'El Capitan has not stored the broker credentials of this tenant. Rotate them there once',
  broker_credentials_pending: 'El Capitan is changing the broker credentials of this tenant. Try again, and if this ' +
    'persists, repeat the rotation there',
  broker_not_configured: 'This El Capitan engine does not manage broker credentials. Configure its RabbitMQ management access',
  configuration_rejected: 'The El Capitan client rejected the mapping settings',
  definition_mismatch: 'El Capitan execute definition does not match the configured tenant and contract',
  discovery_unsupported: 'This El Capitan engine cannot report the tenant and broker credentials of an API key. ' +
    'Upgrade it to v0.7.0',
  engine_unavailable: 'El Capitan did not confirm the mapping',
  tenant_mismatch: 'The API key belongs to another El Capitan tenant',
  tenant_suspended: 'The El Capitan tenant is suspended',
};

/** Repeating the same request cannot fix these. The others can pass once El Capitan changes. */
const DEFINITIVE_REASONS: ReadonlySet<MappingUnavailableReason> = new Set([
  'authentication_rejected', 'broker_credentials_forbidden', 'configuration_rejected', 'definition_mismatch',
  'tenant_mismatch',
]);

/** One tenant's mapping cannot be used now. Other tenants are unaffected and a later attempt may succeed. */
export class MappingUnavailableError extends AppError {
  constructor(readonly reason: MappingUnavailableReason, options?: ErrorOptions) {
    super(DEFINITIVE_REASONS.has(reason) ? 'conflict' : 'upstream_unavailable', MESSAGES[reason], options);
  }
}
