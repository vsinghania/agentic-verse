export type CredentialMechanism = 'bearer' | 'api_key';
export type CredentialHeader = 'x-api-key' | 'api-key';

export interface CredentialRotation {
  secret: string;
  expires_at?: Date | null | undefined;
}

interface CredentialFields extends CredentialRotation {
  binding_key: string;
  allowed_origin: string;
  subject_external_ref?: string | undefined;
}

export type CredentialInput = CredentialFields & (
  | { mechanism: 'bearer' }
  | { mechanism: 'api_key'; header_name: CredentialHeader }
);

export type CredentialBinding =
  | { scope: 'tenant'; credential_id: string; mechanism: CredentialMechanism }
  | { scope: 'subject'; subject_id: string; binding_key: string; mechanism: CredentialMechanism };

export interface CredentialMetadata {
  id: string;
  subject_id: string | null;
  binding_key: string;
  mechanism: CredentialMechanism;
  header_name: CredentialHeader | null;
  allowed_origin: string;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
