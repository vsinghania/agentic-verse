import type { Invocation, InvocationOutcome, InvocationStart, StreamBatch } from './invocation.types.js';

export interface InvocationRecorder {
  readInvocationHistory(): Promise<Invocation[]>;
  recordInvocationStart(id: string, input: InvocationStart): Promise<void>;
  recordInvocationOutcome(kind: InvocationStart['kind'], id: string, result: InvocationOutcome): Promise<void>;
  recordStreamBatch(batch: StreamBatch): Promise<void>;
}
