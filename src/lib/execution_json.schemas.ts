import { z } from 'zod';

import type { JsonValue } from './json.types.js';
import { JsonData } from './json_data.js';

const MAX_EXECUTION_JSON_BYTES = 32 * 1024;

export const execution_json = z.custom<JsonValue>((value) => JsonData.isBounded(value, MAX_EXECUTION_JSON_BYTES));
