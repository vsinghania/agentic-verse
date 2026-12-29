import { ValidationError } from '../lib/app_error.js';

const ENGINE_USER_PREFIX = 'wfe-tenant-';

/**
 * What can be known about a broker URL without connecting to it. El Capitan names the users it creates
 * `wfe-tenant-<tenant_id>.<suffix>`, so a URL issued for another tenant is recognized. A manually created user has any
 * name and proves nothing. Only a running worker shows that RabbitMQ accepts the credentials.
 */
export class MappingBroker {
  static requireTenant(broker_url: string, el_capitan_tenant_id: string): void {
    const username = decodeURIComponent(new URL(broker_url).username);
    if (username.startsWith(ENGINE_USER_PREFIX) && !username.startsWith(`${ENGINE_USER_PREFIX}${el_capitan_tenant_id}.`)) {
      throw new ValidationError('The broker URL was issued for another El Capitan tenant');
    }
  }
}
