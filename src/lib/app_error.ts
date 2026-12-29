export abstract class AppError extends Error {
  protected constructor(readonly code: AppErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export type AppErrorCode =
  | 'invalid_input'
  | 'unauthenticated'
  | 'forbidden'
  | 'tenant_suspended'
  | 'not_found'
  | 'conflict'
  | 'upstream_failure'
  | 'upstream_unavailable'
  | 'internal_error'
  | 'database_unavailable';

export class ValidationError extends AppError {
  constructor(message = 'Invalid request', options?: ErrorOptions) {
    super('invalid_input', message, options);
  }
}

export class UnauthenticatedError extends AppError {
  constructor(message = 'Invalid or missing tenant API key', options?: ErrorOptions) {
    super('unauthenticated', message, options);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Operation is forbidden', options?: ErrorOptions) {
    super('forbidden', message, options);
  }
}

/** The tenant's accepted work still settles. Only new work, changes and tenant requests are refused. */
export class TenantSuspendedError extends AppError {
  constructor(message = 'Tenant is suspended', options?: ErrorOptions) {
    super('tenant_suspended', message, options);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', options?: ErrorOptions) {
    super('not_found', message, options);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Resource state conflicts with this operation', options?: ErrorOptions) {
    super('conflict', message, options);
  }
}

export class UpstreamError extends AppError {
  constructor(message = 'MCP discovery failed', options?: ErrorOptions) {
    super('upstream_failure', message, options);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'MCP endpoint is unavailable', options?: ErrorOptions) {
    super('upstream_unavailable', message, options);
  }
}

export class InternalServerError extends AppError {
  constructor(message = 'Internal server error', options?: ErrorOptions) {
    super('internal_error', message, options);
  }
}

export class DatabaseUnavailableError extends AppError {
  constructor(message = 'Database is unavailable', options?: ErrorOptions) {
    super('database_unavailable', message, options);
  }
}
