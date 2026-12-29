/** The authenticated administrator of this deployment. It belongs to no tenant. */
export interface OperatorContext {
  key_id: string;
}

export interface OperatorKeyInput {
  label: string;
  expires_at?: Date | undefined;
}

export interface OperatorKey {
  id: string;
  label: string;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

export interface IssuedOperatorKey extends OperatorKey {
  api_key: string;
}
