import type { Request, Response } from 'express';
import { z } from 'zod';

import { ValidationError } from '../app_error.js';

type RequestSchemas = Partial<Record<'body' | 'params' | 'query' | 'headers', z.ZodType>>;

export function validateRequest<Schemas extends RequestSchemas>(schemas: Schemas) {
  const schema = z.object(schemas);
  type Validated = z.output<typeof schema>;

  return function <Receiver, HttpResponse extends Response<unknown, { validated: Validated }>, Result>(
    method: (this: Receiver, request: Request, response: HttpResponse) => Result,
    _context: ClassMethodDecoratorContext<Receiver, (request: Request, response: HttpResponse) => Result>,
  ) {
    return function (this: Receiver, request: Request, response: HttpResponse): Result {
      const parsed = schema.safeParse(request);
      if (!parsed.success) {
        throw new ValidationError(undefined, { cause: parsed.error });
      }
      response.locals.validated = parsed.data;
      return method.call(this, request, response);
    };
  };
}
