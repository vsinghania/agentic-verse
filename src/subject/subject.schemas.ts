import { z } from 'zod';

import { MAX_SUBJECT_EXTERNAL_REF_LENGTH } from './subject.types.js';

export const subject_external_ref = z.string().trim().min(1).max(MAX_SUBJECT_EXTERNAL_REF_LENGTH);
