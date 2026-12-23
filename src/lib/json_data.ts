import type { JsonValue } from './json.types.js';

export class JsonData {
  static isBounded(value: unknown, max_bytes: number, max_depth = 24): value is JsonValue {
    const seen = new Set<object>();
    return this.isJson(value, max_depth, seen, { remaining: 16_384 }) &&
      Buffer.byteLength(JSON.stringify(value)) <= max_bytes;
  }

  static canonical(value: JsonValue): string {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return '[' + value.map((item) => this.canonical(item)).join(',') + ']';
    }
    const fields: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined) {
        fields.push(JSON.stringify(key) + ':' + this.canonical(item));
      }
    }
    return '{' + fields.join(',') + '}';
  }

  private static isJson(value: unknown, depth: number, seen: Set<object>, budget: { remaining: number }): value is JsonValue {
    if (--budget.remaining < 0 || depth < 0) {
      return false;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
      return typeof value !== 'string' || !/[\u0000\uD800-\uDFFF]/u.test(value);
    }
    if (typeof value !== 'object' || seen.has(value)) {
      return false;
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      return false;
    }
    seen.add(value);
    const keys = Object.keys(value);
    if (array && keys.length !== value.length ||
        Object.getOwnPropertyNames(value).length !== keys.length + (array ? 1 : 0) ||
        Object.getOwnPropertySymbols(value).length > 0) {
      return false;
    }
    for (const [index, key] of keys.entries()) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if ((array && key !== String(index)) || /[\u0000\uD800-\uDFFF]/u.test(key) ||
          !field || !('value' in field) || !this.isJson(field.value, depth - 1, seen, budget)) {
        return false;
      }
    }
    seen.delete(value);
    return true;
  }
}
