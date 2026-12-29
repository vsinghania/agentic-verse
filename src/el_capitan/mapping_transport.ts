import { ValidationError } from '../lib/app_error.js';
import type { ElCapitanMappingSettings } from './el_capitan.types.js';

type MappingAddresses = Pick<ElCapitanMappingSettings, 'broker_url'> & { endpoint: string };

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
// El Capitan's fixed names and internal ports on the shared Docker network of a local machine.
const COMPOSE_ENDPOINT = 'http://el-capitan:8080/';
const COMPOSE_BROKER_HOST = 'el-capitan-rabbitmq:5672';

/**
 * Decides where a mapping may send credentials without TLS. Loopback is always allowed. The two Compose addresses also
 * need the deployment's opt-in. Every other address requires HTTPS or AMQPS.
 */
export class MappingTransport {
  constructor(private readonly allow_local_compose: boolean) {}

  /** Recognizes an address that some deployment may use. `requireAllowed` applies this deployment's choice. */
  static isKnownEndpoint(url: URL): boolean {
    return url.protocol === 'https:' ||
      url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname) ||
      url.href === COMPOSE_ENDPOINT;
  }

  static isKnownBroker(url: URL): boolean {
    return url.protocol === 'amqps:' ||
      url.protocol === 'amqp:' && (LOOPBACK_HOSTS.includes(url.hostname) || url.host === COMPOSE_BROKER_HOST);
  }

  isAllowed({ endpoint, broker_url }: MappingAddresses): boolean {
    return this.isEndpointAllowed(endpoint) && (this.allow_local_compose || !this.isComposeBroker(broker_url));
  }

  requireAllowed(addresses: MappingAddresses): void {
    if (!this.isAllowed(addresses)) {
      throw new ValidationError(
        'Plain HTTP and AMQP to the local Compose network need ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT=true',
      );
    }
  }

  isEndpointAllowed(endpoint: string): boolean {
    return this.allow_local_compose || !this.isComposeEndpoint(endpoint);
  }

  private isComposeEndpoint(endpoint: string): boolean {
    return new URL(endpoint).href === COMPOSE_ENDPOINT;
  }

  private isComposeBroker(broker_url: string): boolean {
    const url = new URL(broker_url);
    return url.protocol === 'amqp:' && url.host === COMPOSE_BROKER_HOST;
  }
}
