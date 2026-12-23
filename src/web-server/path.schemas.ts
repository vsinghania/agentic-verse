import { z } from 'zod';

export const id_params = z.object({ id: z.uuid() });
