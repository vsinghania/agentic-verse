import type { Invocation, InvocationOutcome, InvocationStart, StreamBatch } from './invocation.types.js';

export interface InvocationRecorder {
  history(): Promise<Invocation[]>;
  start(id: string, input: InvocationStart): Promise<void>;
  finish(kind: InvocationStart['kind'], id: string, result: InvocationOutcome): Promise<void>;
  flush(batch: StreamBatch): Promise<void>;
}
