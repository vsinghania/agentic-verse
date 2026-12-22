import { z } from 'zod';

import { subject_external_ref } from '../subject/subject.types.js';

export const credential_binding_key = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,100}$/);
export const credential_mechanism = z.enum(['bearer', 'api_key']);
export const credential_header = z.enum(['x-api-key', 'api-key']);

const origin = z.string().max(512).refine((value) => {
  const url = URL.parse(value);
  return url && (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
}).transform((value) => new URL(value).origin);

const rotation_fields = {
  secret: z.string().regex(/^[!-~]{1,4096}$/),
  expires_at: z.iso.datetime().transform((value) => new Date(value)).nullable().optional(),
};

const credential_fields = {
  ...rotation_fields,
  binding_key: credential_binding_key,
  allowed_origin: origin,
  subject_external_ref: subject_external_ref.optional(),
};

export const credential_input = z.discriminatedUnion('mechanism', [
  z.strictObject({ ...credential_fields, mechanism: z.literal('bearer') }),
  z.strictObject({
    ...credential_fields,
    mechanism: z.literal('api_key'),
    header_name: credential_header.default('x-api-key'),
  }),
]);

export const credential_rotation = z.strictObject(rotation_fields);

export type CredentialInput = z.output<typeof credential_input>;
export type CredentialRotation = z.output<typeof credential_rotation>;
export type CredentialMechanism = z.output<typeof credential_mechanism>;

export type CredentialBinding =
  | { scope: 'tenant'; credential_id: string; mechanism: CredentialMechanism }
  | { scope: 'subject'; subject_id: string; binding_key: string; mechanism: CredentialMechanism };
