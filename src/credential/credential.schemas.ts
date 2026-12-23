import { z } from 'zod';

import type { CredentialMechanism } from './credential.types.js';

export const credential_binding_key = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,100}$/);
export const credential_mechanism = z.enum(['bearer', 'api_key']) satisfies z.ZodType<CredentialMechanism>;
