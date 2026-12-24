import type { StreamEvent } from '@openai/agents';

import type { InvocationRecorder } from '../invocation_interface.js';
import type { StreamBatch } from '../invocation.types.js';

export class ModelEvents {
  private events: StreamBatch['events'] = [];
  private text = '';
  private timer: NodeJS.Timeout | undefined;
  private pending: Promise<void> = Promise.resolve();
  private failure: unknown;

  constructor(
    private readonly recorder: InvocationRecorder,
    private readonly model_id: string,
    private readonly root: boolean,
  ) {}

  async observe(event: StreamEvent) {
    if (this.failure) {
      throw this.failure;
    }
    if (this.events.length === 0) {
      await this.pending;
      if (this.failure) {
        throw this.failure;
      }
    }
    // Provider metadata can contain request bodies and headers. Only preserve the SDK event projection.
    const delta = event.type === 'output_text_delta' ? event.delta : '';
    if (Buffer.byteLength(delta) > 1024 || Buffer.byteLength(this.text + delta) > 1024) {
      await this.flush();
    }
    const text = Array.from(delta).slice(0, 1024).join('');
    const native_type = event.type === 'model' && typeof event.event?.type === 'string' &&
      /^response\.[a-z_.]{1,64}$/.test(event.event.type) ? event.event.type : undefined;
    const payload = {
      model_id: this.model_id,
      ...(native_type ? { native_type } : {}),
      ...(delta ? { delta: text, truncated: text !== delta } : {}),
    };
    this.events.push({ event_type: event.type, payload });
    if (this.root) {
      this.text += text;
    }
    if (this.events.length >= 32 || Buffer.byteLength(this.text) >= 1024) {
      await this.flush();
    } else {
      this.timer ??= setTimeout(() => this.schedule(), 150);
    }
  }

  async flush() {
    this.schedule();
    await this.pending;
    if (this.failure) {
      throw this.failure;
    }
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.events.length) {
      return;
    }
    const batch = { model_id: this.model_id, events: this.events, text: this.text };
    this.events = [];
    this.text = '';
    this.pending = this.pending.then(async () => {
      if (!this.failure) {
        await this.recorder.flush(batch);
      }
    }).catch((error: unknown) => {
      this.failure = error;
    });
  }
}
