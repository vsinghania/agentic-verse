export interface McpEgressOrigin {
  id: string;
  origin: string;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface McpEgressOriginInput {
  origin: string;
}

export interface McpEgressOriginPatch {
  enabled: boolean;
}
