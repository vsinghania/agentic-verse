import type { TaskGateway, TaskGatewayFactory } from '../../coordinator/task_gateway_interface.js';
import type { ElCapitanMapping } from '../el_capitan.types.js';
import type { MappingTransport } from '../mapping_transport.js';
import type { MappingVerifierInterface } from '../mapping_verifier_interface.js';
import { ElCapitanClientFactory } from './el_capitan_client_factory.js';
import { ElCapitanDispatch } from './el_capitan_dispatch.js';

export class ElCapitanGatewayFactory implements TaskGatewayFactory {
  constructor(
    private readonly mapping_verifier: MappingVerifierInterface,
    private readonly mapping_transport: MappingTransport,
  ) {}

  async createGateway(mapping: ElCapitanMapping, signal: AbortSignal): Promise<TaskGateway> {
    await this.mapping_verifier.verifyMapping(mapping, signal);
    const client = ElCapitanClientFactory.create(this.mapping_transport.resolveAccess(mapping.credentials));
    return new ElCapitanDispatch(
      client.tasks,
      mapping.definition_version_id,
      mapping.session_definition?.definition_version_id,
      client.suspensions,
    );
  }
}
