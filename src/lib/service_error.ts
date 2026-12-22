const ERRORS = {
  invalid_input: [400, 'Invalid request'],
  unauthenticated: [401, 'Invalid or missing tenant API key'],
  forbidden: [403, 'Operation is forbidden'],
  not_found: [404, 'Resource not found'],
  conflict: [409, 'Resource state conflicts with this operation'],
  upstream_failure: [502, 'MCP discovery failed'],
  upstream_unavailable: [503, 'MCP endpoint is unavailable'],
} as const;

export class ServiceError extends Error {
  readonly status: number;

  constructor(
    readonly code: keyof typeof ERRORS,
    message: string = ERRORS[code][1],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ServiceError';
    this.status = ERRORS[code][0];
  }
}
