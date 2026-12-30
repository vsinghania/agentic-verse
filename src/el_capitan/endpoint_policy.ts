import { ServiceUnavailableError, ValidationError } from '../lib/app_error.js';
import type { MappingTransport } from './mapping_transport.js';

/**
 * Decides which El Capitan endpoints may receive an API key for discovery. The deployment lists them, so neither a
 * request nor a stored mapping chooses freely. Workers and the operator CLI do not use this list.
 */
export class EndpointPolicy {
  private readonly allowed_endpoints: ReadonlySet<string>;

  constructor(allowed_endpoints: readonly string[], private readonly mapping_transport: MappingTransport) {
    this.allowed_endpoints = new Set(allowed_endpoints.map((endpoint) => this.normalize(endpoint)));
  }

  requireAllowed(endpoint: string): void {
    if (this.allowed_endpoints.size === 0) {
      throw new ServiceUnavailableError('EL_CAPITAN_ALLOWED_ENDPOINTS is not configured');
    }
    if (!this.allowed_endpoints.has(this.normalize(endpoint))) {
      throw new ValidationError('The El Capitan endpoint is not in EL_CAPITAN_ALLOWED_ENDPOINTS');
    }
    this.mapping_transport.requireEndpointAllowed(endpoint);
  }

  private normalize(endpoint: string): string {
    return new URL(endpoint).href.replace(/\/+$/, '');
  }
}
