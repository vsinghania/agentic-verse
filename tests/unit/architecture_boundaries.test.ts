import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { test } from 'node:test';

import ts from 'typescript';

const SHARED_SOURCE_DIRECTORIES = new Set(['lib', 'platform', 'web-server', 'bootstrap']);

function importViolation(source: string, specifier: string): string | undefined {
  const target = specifier.startsWith('.')
    ? posix.join(posix.dirname(source), specifier).replace(/\.js$/, '.ts')
    : specifier;
  const contract = target.endsWith('_interface.ts');
  const repository = target.includes('/repositories/');
  const adapter = target.includes('/adapters/');
  const concrete_service = target.endsWith('_service.ts');
  const zod = /^zod(\/|$)/.test(target);
  const persistence = /^(drizzle-orm|pg)(\/|$)/.test(target) ||
    target.endsWith('.schema.ts') || (target.startsWith('src/platform/database/') && !contract);
  const plain = source.endsWith('.types.ts') || source.endsWith('_interface.ts') || source === 'src/lib/pagination.ts';
  const controller = source.endsWith('.controller.ts') || source.startsWith('src/web-server/middlewares/');
  const feature = source.split('/')[1];
  const composition = source === 'src/worker/main.ts' || source === 'src/coordinator/main.ts';
  const generic_transactions = source.startsWith('src/platform/transaction/') ||
    source === 'src/lib/decorators/transaction_decorators.ts';
  const orm = /^(drizzle-orm|pg)(\/|$)/.test(target);
  const domain = !composition && feature !== undefined && !SHARED_SOURCE_DIRECTORIES.has(feature) &&
    !source.includes('/repositories/') && !source.includes('/adapters/') && !source.endsWith('.schemas.ts');

  const plain_dependency = target.endsWith('.types.ts') || contract || target === 'src/lib/pagination.ts';
  if (generic_transactions && specifier !== 'node:async_hooks' &&
      (!target.startsWith('src/platform/transaction/') || !contract)) {
    return 'generic transaction code depends only on its own contracts and ALS';
  }
  if (source === 'src/run/repositories/run_attempt_repository.ts' &&
      target === 'src/run/repositories/invocation_repository.ts') {
    return 'inject the invocation repository through its contract';
  }
  if (orm && !source.includes('/repositories/') && !source.startsWith('src/platform/database/')) {
    return 'ORM imports are confined to persistence';
  }
  if (source.startsWith('src/platform/lifecycle/') && specifier.startsWith('.') && !target.startsWith('src/platform/')) {
    return 'process lifecycle is independent of roles and capabilities';
  }
  if (feature === 'runtime' && target.startsWith('src/run/')) {
    return 'runtime is independent of run persistence and orchestration';
  }
  if (target === 'src/runtime/runtime_registry.ts' && feature !== 'bootstrap') {
    return 'composition fixes the runtime registry and consumers use its contract';
  }
  if (feature === 'tenant_mapping' && target.startsWith('src/el_capitan/')) {
    return 'tenant mappings are independent of the products they target';
  }
  if (/^(@openai\/agents|openai)/.test(specifier) && !source.startsWith('src/runtime/adapters/')) {
    return 'OpenAI SDK stays inside runtime adapters';
  }
  if (specifier === 'el-capitan-sdk' && !source.startsWith('src/el_capitan/adapters/')) {
    return 'El Capitan SDK stays inside its adapters';
  }
  if (plain && (zod || persistence || (specifier.startsWith('.') && !plain_dependency))) {
    return 'plain models and contracts depend on types and contracts';
  }
  if (controller && (persistence || repository || concrete_service)) {
    return 'HTTP handlers depend on service contracts';
  }
  if (repository && feature !== target.split('/')[1] && !source.includes('/repositories/') &&
      !SHARED_SOURCE_DIRECTORIES.has(feature ?? '')) {
    return 'other capabilities are reached through services, except inside one persistence transaction';
  }
  if (domain && (persistence || ((repository || adapter) && !contract) ||
      (concrete_service && !target.startsWith(`src/${feature}/`)) || zod)) {
    return 'domain code depends on explicit interfaces and feature decoders';
  }
  return undefined;
}

function violations(source: string, contents: string): string[] {
  const tree = ts.createSourceFile(source, contents, ts.ScriptTarget.Latest, true);
  const failures: string[] = [];
  for (const statement of tree.statements) {
    if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
      const specifier = statement.moduleSpecifier;
      if (specifier && ts.isStringLiteral(specifier)) {
        const reason = importViolation(source, specifier.text);
        if (reason) {
          failures.push(`${source} imports ${specifier.text}: ${reason}`);
        }
      }
    }
  }
  if (source !== 'src/platform/database/drizzle_transaction_driver.ts' &&
      source !== 'src/platform/transaction/transaction_manager.ts') {
    function inspect(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'transaction') {
        failures.push(`${source}: native transaction calls belong in the transaction driver`);
      }
      ts.forEachChild(node, inspect);
    }
    inspect(tree);
  }
  return failures;
}

test('production imports respect service, repository and plain-model boundaries', () => {
  const failures: string[] = [];
  for (const filename of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (filename.endsWith('.ts')) {
      const source = `src/${filename}`;
      failures.push(...violations(source, readFileSync(source, 'utf8')));
    }
  }
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('architecture import checks distinguish contracts, schemas and concrete dependencies', () => {
  const cases = [
    ['src/web-server/session/session.controller.ts', "import type { SessionService } from '../../session/session_service.js';"],
    ['src/session/session_service.ts', "import { SessionRepository } from './repositories/session_repository.js';"],
    ['src/run/run_service.ts', "import type { SessionService } from '../session/session_service.js';"],
    ['src/session/session.types.ts', "import type { WorkerTask } from 'el-capitan-sdk';"],
    ['src/runtime/adapters/openai_session_history.ts', "import type { RunRecord } from '../../run/run.types.js';"],
    ['src/run/repositories/run_attempt_repository.ts', "import { InvocationRepository } from './invocation_repository.js';"],
    ['src/agent/agent.types.ts', "import type { z } from 'zod';"],
    ['src/agent/agent.types.ts', "import type { AgentGraph } from './agent_graph.js';"],
    ['src/agent/repositories/agent_repository_interface.ts', "export type { AgentRepository } from './agent_repository.js';"],
    ['src/agent/agent_service.ts', "import type { NodePgDatabase } from 'drizzle-orm/node-postgres';"],
    ['src/platform/transaction/transaction_manager.ts', "import { Database } from '../database/database.js';"],
    ['src/lib/decorators/transaction_decorators.ts', "import type { NodePgDatabase } from 'drizzle-orm/node-postgres';"],
    ['src/runtime/runtime.schemas.ts', "import { run_task_input } from '../run/run.schemas.js';"],
    ['src/runtime/runtime_error.ts', "import type { RunError } from '../run/run.types.js';"],
    ['src/run/run_executor.ts', "import { ElCapitanWorker } from 'el-capitan-sdk';"],
    ['src/run/run_executor.ts', "import type { RuntimeRegistry } from '../runtime/runtime_registry.js';"],
    ['src/run/run_service.ts', "import { Database } from '../platform/database/database.js';"],
    ['src/agent/agent_graph.ts', "import type { agents } from './repositories/agent.schema.js';"],
    ['src/web-server/agent/agent.controller.ts', "import { AgentService } from '../../agent/agent_service.js';"],
    ['src/platform/lifecycle/process_lifecycle.ts', "import { ElCapitanConfig } from '../../el_capitan/el_capitan.schemas.js';"],
    ['src/worker/worker_supervisor.ts', "import { ElCapitanTenantWorker } from '../el_capitan/adapters/el_capitan_tenant_worker.js';"],
    ['src/worker/worker_supervisor.ts', "import type { ElCapitanWorker } from 'el-capitan-sdk';"],
    ['src/bootstrap/worker_bootstrap.ts', "import { ElCapitanWorker } from 'el-capitan-sdk';"],
    ['src/runtime/runtime_execution_control.ts', "import type { Runner } from '@openai/agents';"],
    ['src/run/run_attempt_invocation_recorder.ts', "import type { OpenAiExecution } from '../runtime/adapters/openai_execution.js';"],
    [
      'src/mcp_server/adapters/mcp_tool_provider.ts',
      "import type { ToolRepositoryInterface } from '../../tool/repositories/tool_repository_interface.js';",
    ],
    [
      'src/worker/worker_supervisor.ts',
      "import type { TenantRepositoryInterface } from '../tenant/repositories/tenant_repository_interface.js';",
    ],
    [
      'src/tenant_mapping/tenant_mapping_service.ts',
      "import type { ElCapitanMapping } from '../el_capitan/el_capitan.types.js';",
    ],
    [
      'src/web-server/middlewares/operator_auth.ts',
      "import type { OperatorService } from '../../operator/operator_service.js';",
    ],
    [
      'src/tenant_provisioning/tenant_provisioning_service.ts',
      "import type { ElCapitanProvisioningService } from '../el_capitan/el_capitan_provisioning_service.js';",
    ],
    ['src/coordinator/coordinator.ts', "import { ElCapitanClientFactory } from '../el_capitan/adapters/el_capitan_client_factory.js';"],
    ['src/mcp_server/mcp_server_service.ts', "import type { McpDiscovery } from './adapters/mcp_discovery.js';"],
  ];
  for (const [source, contents] of cases) {
    assert.ok(source && contents);
    assert.equal(violations(source, contents).length, 1, contents);
  }
  assert.deepEqual(violations(
    'src/agent/agent_service.ts',
    "import type { AgentRepositoryInterface } from './repositories/agent_repository_interface.js';",
  ), []);
});
