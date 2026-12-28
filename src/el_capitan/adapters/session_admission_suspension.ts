import { JsonData } from '../../lib/json_data.js';
import { z } from 'zod';
import type { JsonSchema, WorkerTask } from 'el-capitan-sdk';
import { PermanentTaskError, WorkerOutcome } from 'el-capitan-sdk';

const marker = z.strictObject({
  kind: z.literal('session_admission'),
  session_id: z.uuid(),
  run_id: z.uuid(),
});

export class SessionAdmissionSuspension {
  static get schema(): JsonSchema {
    const schema: unknown = JSON.parse(JSON.stringify(z.toJSONSchema(marker)));
    if (!JsonData.isBounded(schema, 4096) || schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
      throw new Error('Invalid session admission schema');
    }
    return schema;
  }

  static matches(value: unknown, session_id: string, run_id: string): boolean {
    const parsed = marker.safeParse(value);
    return parsed.success && parsed.data.session_id === session_id && parsed.data.run_id === run_id;
  }

  static marker(session_id: string, run_id: string) {
    return { kind: 'session_admission', session_id, run_id };
  }

  static suspend(task: WorkerTask, session_id: string, run_id: string, timeout_ms?: number) {
    if (task.suspension_count >= task.max_suspensions || task.pending_resume || task.checkpoint_state !== undefined) {
      throw new PermanentTaskError('Session admission suspension is unavailable');
    }
    const state = this.marker(session_id, run_id);
    return WorkerOutcome.suspend({
      checkpoint: state,
      request: state,
      ...(timeout_ms === undefined ? {} : { timeout_ms }),
    });
  }

  static readResumedRunId(task: WorkerTask, session_id: string): string | undefined {
    if (task.suspension_count === 0 && !task.pending_resume && task.checkpoint_state === undefined) {
      return;
    }
    const checkpoint = marker.safeParse(task.checkpoint_state);
    if (task.suspension_count !== 1 || !checkpoint.success || checkpoint.data.session_id !== session_id) {
      throw new PermanentTaskError('Invalid session admission checkpoint');
    }
    const run_id = checkpoint.data.run_id;
    if (task.pending_resume && !this.matches(task.pending_resume.input, session_id, run_id)) {
      throw new PermanentTaskError('Invalid session admission resume');
    }
    return run_id;
  }

  static async acknowledgeResume(task: WorkerTask, session_id: string, run_id: string, signal: AbortSignal) {
    if (task.pending_resume) {
      // A later delivery can already have acknowledged the same resume on a previous attempt.
      await task.checkpoint({ state: this.marker(session_id, run_id), consume_resume_input: true }, signal);
    }
  }
}
