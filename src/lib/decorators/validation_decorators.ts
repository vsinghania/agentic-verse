import type { z } from 'zod';

import { ServiceError } from '../service_error.js';

export class RequestDto<Input> {
  private parsed: { value: Input } | undefined;

  constructor(private readonly raw: unknown) {}

  validate(schema: z.ZodType<Input>): void {
    const parsed = schema.safeParse(this.raw);
    if (!parsed.success) {
      throw new ServiceError('invalid_input', undefined, { cause: parsed.error });
    }
    this.parsed = { value: parsed.data };
  }

  get value(): Input {
    if (!this.parsed) {
      throw new Error('Request DTO must be validated before use');
    }
    return this.parsed.value;
  }
}

export function validateRequest<Input>(schema: z.ZodType<Input>) {
  return function <Receiver, Args extends unknown[], Result>(
    method: (this: Receiver, dto: RequestDto<Input>, ...args: Args) => Result,
    _context: ClassMethodDecoratorContext<Receiver, (dto: RequestDto<Input>, ...args: Args) => Result>,
  ) {
    return function (this: Receiver, dto: RequestDto<Input>, ...args: Args): Result {
      dto.validate(schema);
      return method.call(this, dto, ...args);
    };
  };
}
