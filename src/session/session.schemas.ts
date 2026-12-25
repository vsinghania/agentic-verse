import { z } from 'zod';

import { agent_selector } from '../agent/agent.schemas.js';
import { subject_external_ref } from '../subject/subject.schemas.js';
import type { SessionCreate } from './session.types.js';
import { CONTINUATION_POLICIES } from './session.types.js';

export const session_create = z.strictObject({
  agent: agent_selector,
  subject_external_ref: subject_external_ref.optional(),
  continuation_policy: z.enum(CONTINUATION_POLICIES).default('entry_agent'),
}) satisfies z.ZodType<SessionCreate>;
