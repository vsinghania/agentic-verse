import { Ajv } from 'ajv';

import { JsonData } from '../lib/json_data.js';

const MAX_SCHEMA_BYTES = 32 * 1024;
const MAX_SCHEMA_DEPTH = 12;

export class ToolInputSchema {
  /** The same rules admit an idempotency attestation and every later execution that relies on it. */
  static isSupported(schema: Record<string, unknown>, keyed: boolean): boolean {
    if (!JsonData.isBounded(schema, MAX_SCHEMA_BYTES, MAX_SCHEMA_DEPTH) || schema.type !== 'object') {
      return false;
    }
    // Remote schemas must not introduce unbounded regular expressions or recursive validators.
    if (/"(?:pattern|patternProperties|\$ref|\$dynamicRef|\$recursiveRef)"\s*:/.test(JSON.stringify(schema))) {
      return false;
    }
    const properties = schema.properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
      return false;
    }
    const requires_key = Array.isArray(schema.required) && schema.required.includes('idempotency_key');
    // Without an attestation nothing trusted can supply a required key, and the model must not choose one.
    if (requires_key !== keyed || keyed && !this.declaresKey(properties)) {
      return false;
    }
    return this.compiles(schema);
  }

  private static declaresKey(properties: object): boolean {
    const key = Object.getOwnPropertyDescriptor(properties, 'idempotency_key')?.value;
    return key?.type === 'string' && !Object.hasOwn(properties, 'retry_of');
  }

  private static compiles(schema: Record<string, unknown>): boolean {
    try {
      // Ajv retains compiled schemas by object identity, even after removeSchema. Every load decodes a new
      // object and workers are long-lived, so the validator must not outlive the check.
      const validator = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });
      validator.compile(schema);
      return true;
    } catch {
      return false;
    }
  }
}
