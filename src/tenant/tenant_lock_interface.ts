export interface TenantLockInterface {
  acquire(tenant_id: string): Promise<void>;
}
