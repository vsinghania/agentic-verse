import type { RunExecutorInterface } from '../../run/run_executor_interface.js';
import type { ExternalRunAdmission } from '../../run/run_service_interface.js';
import type { TenantWorkerFactory, WorkerRunner } from '../../worker/worker_runner_interface.js';
import type { ElCapitanMapping } from '../el_capitan.types.js';
import type { ElCapitanMappingLookup } from '../el_capitan_mapping_lookup_interface.js';
import type { MappingTransport } from '../mapping_transport.js';
import { ElCapitanTenantWorker } from './el_capitan_tenant_worker.js';

export class ElCapitanWorkerFactory implements TenantWorkerFactory {
  constructor(
    private readonly mapping_lookup: ElCapitanMappingLookup,
    private readonly mapping_transport: MappingTransport,
    private readonly external_run_admission: ExternalRunAdmission,
    private readonly run_executor: RunExecutorInterface,
    private readonly shutdown_drain_ms: number,
  ) {}

  createWorker(mapping: ElCapitanMapping): WorkerRunner {
    return new ElCapitanTenantWorker(
      mapping,
      this.mapping_transport.resolveAccess(mapping.credentials),
      this.mapping_lookup,
      this.external_run_admission,
      this.run_executor,
      this.shutdown_drain_ms,
    );
  }
}
