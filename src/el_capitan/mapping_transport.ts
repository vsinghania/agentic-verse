import { ValidationError } from '../lib/app_error.js';
import type { ElCapitanCredentials, ElCapitanMappingSettings, EngineAccess } from './el_capitan.types.js';

type MappingAddresses = Pick<ElCapitanMappingSettings, 'broker_url'> & { endpoint: string };

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
// El Capitan's fixed names and internal ports on the shared Docker network of a local machine.
const COMPOSE_ORIGIN = 'http://el-capitan:8080';
const COMPOSE_ENDPOINT = `${COMPOSE_ORIGIN}/`;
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
      throw this.composeRefusal();
    }
  }

  /** For a request that is sent before the broker address is known. */
  requireEndpointAllowed(endpoint: string): void {
    // The request schema refuses these too, but the deployment's default endpoint does not pass it.
    if (!MappingTransport.isKnownEndpoint(new URL(endpoint))) {
      throw new ValidationError('A remote El Capitan endpoint must use HTTPS');
    }
    if (!this.isEndpointAllowed(endpoint)) {
      throw this.composeRefusal();
    }
  }

  isEndpointAllowed(endpoint: string): boolean {
    return this.allow_local_compose || !this.isComposeEndpoint(endpoint);
  }

  /** The SDK refuses plain HTTP outside loopback on its own. It gets an exception only for the address allowed here. */
  resolveAccess(credentials: ElCapitanCredentials): EngineAccess {
    return this.allow_local_compose && this.isComposeEndpoint(credentials.endpoint)
      ? { ...credentials, insecure_http_origin: COMPOSE_ORIGIN }
      : credentials;
  }

  private composeRefusal(): ValidationError {
    return new ValidationError(
      'Plain HTTP and AMQP to the local Compose network need ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT=true',
    );
  }

  private isComposeEndpoint(endpoint: string): boolean {
    return new URL(endpoint).href === COMPOSE_ENDPOINT;
  }

  private isComposeBroker(broker_url: string): boolean {
    const url = new URL(broker_url);
    return url.protocol === 'amqp:' && url.host === COMPOSE_BROKER_HOST;
  }
}
