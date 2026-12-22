import { z } from 'zod';

export const MAX_SUBJECT_EXTERNAL_REF_LENGTH = 256;
export const subject_external_ref = z.string().trim().min(1).max(MAX_SUBJECT_EXTERNAL_REF_LENGTH);
