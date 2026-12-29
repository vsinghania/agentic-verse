import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { parse } from 'yaml';
import { z } from 'zod';

const named_value = z.object({
  name: z.string(),
  value: z.string().default(''),
  type: z.string().optional(),
  description: z.string().optional(),
  disabled: z.boolean().default(false),
});
const auth = z.union([z.literal('inherit'), z.object({ type: z.literal('bearer'), token: z.string() })]);
const script = z.object({ type: z.enum(['before-request', 'after-response', 'tests']), code: z.string() });
const info = z.object({ name: z.string(), seq: z.int().positive(), tags: z.array(z.string()).default([]) });
const folder_file = z.object({
  info,
  request: z.object({
    auth: auth.optional(),
    variables: z.array(named_value).default([]),
    scripts: z.array(script).default([]),
  }).prefault({}),
});
const request_file = z.object({
  info,
  http: z.object({
    method: z.string(),
    url: z.string(),
    headers: z.array(named_value).default([]),
    params: z.array(named_value).default([]),
    body: z.object({ type: z.enum(['json', 'text']), data: z.string() }).optional(),
    auth: auth.optional(),
  }),
  runtime: z.object({
    scripts: z.array(script).default([]),
    assertions: z.array(z.object({ expression: z.string(), operator: z.enum(['eq', 'in']), value: z.string() })),
  }),
});
const environment_file = z.object({ variables: z.array(named_value) });

export type BrunoScript = z.output<typeof script>;
export type BrunoValue = z.output<typeof named_value>;

export interface BrunoFolder {
  path: string;
  name: string;
  seq: number;
  token: string | undefined;
  variables: BrunoValue[];
  scripts: BrunoScript[];
}

export interface BrunoRequest {
  /** Path in the collection, without the extension. */
  path: string;
  folder: string;
  name: string;
  seq: number;
  tags: string[];
  /** The method and route, such as `GET /v1/runs/:id`. */
  operation: string;
  url: string;
  headers: BrunoValue[];
  params: BrunoValue[];
  body: { type: 'json' | 'text'; data: string } | undefined;
  /** The effective bearer token template, after folder inheritance. */
  token: string | undefined;
  scripts: BrunoScript[];
  statuses: number[];
  /** The whole file. It is searched for variable references. */
  source: string;
}

/** Reads the collection files in the order in which Bruno runs them. */
export class BrunoCollection {
  readonly folders = new Map<string, BrunoFolder>();
  readonly requests: BrunoRequest[] = [];
  readonly environment: BrunoValue[];

  constructor(readonly root: string) {
    this.environment = environment_file.parse(this.readYaml('environments/Local.yml')).variables;
    for (const section of ['API', 'Tests']) {
      this.readFolder(section, undefined);
    }
  }

  get sections(): string[] {
    return this.listDirectories('.').filter((name) => name !== 'environments');
  }

  /** Folder variables that apply to a request. */
  findFolderVariables({ folder }: BrunoRequest): BrunoValue[] {
    const variables: BrunoValue[] = [];
    for (let path = folder; path !== '.'; path = dirname(path)) {
      variables.push(...this.folders.get(path)?.variables ?? []);
    }
    return variables;
  }

  private readFolder(path: string, inherited_token: string | undefined): void {
    const { info: details, request } = folder_file.parse(this.readYaml(join(path, 'folder.yml')));
    const token = this.resolveToken(request.auth, inherited_token);
    this.folders.set(path, {
      path, name: details.name, seq: details.seq, token, variables: request.variables, scripts: request.scripts,
    });

    for (const name of this.listDirectories(path)) {
      this.readFolder(join(path, name), token);
    }
    const requests: BrunoRequest[] = [];
    for (const name of readdirSync(join(this.root, path)).filter((file) => file.endsWith('.yml') && file !== 'folder.yml')) {
      requests.push(this.readRequest(join(path, name), token));
    }
    this.requests.push(...requests.sort((left, right) => left.seq - right.seq));
  }

  private readRequest(file: string, inherited_token: string | undefined): BrunoRequest {
    const { info: details, http, runtime } = request_file.parse(this.readYaml(file));
    const [status] = runtime.assertions.filter(({ expression }) => expression === 'res.status');
    return {
      path: file.replace(/\.yml$/, ''),
      folder: dirname(file),
      name: details.name,
      seq: details.seq,
      tags: details.tags,
      operation: `${http.method} ${http.url.replace('{{baseUrl}}', '').replace(/\?.*/, '')}`,
      url: http.url,
      headers: http.headers,
      params: http.params,
      body: http.body,
      token: this.resolveToken(http.auth, inherited_token),
      scripts: runtime.scripts,
      statuses: status?.value.split(', ').map(Number) ?? [],
      source: readFileSync(join(this.root, file), 'utf8'),
    };
  }

  private resolveToken(value: z.output<typeof auth> | undefined, inherited: string | undefined): string | undefined {
    return value === 'inherit' ? inherited : value?.token;
  }

  private listDirectories(path: string): string[] {
    const entries = readdirSync(join(this.root, path), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  }

  private readYaml(path: string): unknown {
    return parse(readFileSync(join(this.root, path), 'utf8'));
  }
}
