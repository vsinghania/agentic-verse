# M3 standalone OpenAI Agents execution

For sessions and the latest migration see [M4](m4_sessions.md). Apply migration `0009_m3_invocations` with `npm run db:migrate` before deploying the API, coordinator and worker. Follow the [M2 setup](m2_execution.md) for tenant mappings, credentials, RabbitMQ and the execute definition. The migration adds agent, tool and model invocation tables, a tenant-aware tool identity constraint and a policy snapshot on each outbox row. Existing rows receive the original M2 policy. Upgrade the engine and all coordinators before enabling overall timeouts at admission. Each coordinator must understand the stored policy before processing it.

The lockfile pins the [El Capitan TypeScript SDK 0.7.0 prerelease](https://github.com/vsinghania/el-capitan/releases/tag/typescript-sdk-v0.7.0) from GitHub Releases. The verified asset has SHA-256 `4cdb8e4701e8249c6d1b02b34053e36c7016ee0afb2c6eac1be8966411377659` and npm integrity `sha512-uvmr07JorUi1c8fQvcoZNoplWDW3bOzGNy62sqADLnXHFlIm9i+GgHQw25A6qfTPqr+szWpsxlVwC1yP8wjgOQ==`. The supported engines are [El Capitan v0.5.0](https://github.com/vsinghania/el-capitan/tree/v0.5.0) on schema 15, [v0.6.0](https://github.com/vsinghania/el-capitan/tree/v0.6.0) on schema 16 and [v0.7.0](https://github.com/vsinghania/el-capitan/tree/v0.7.0) on schema 17.

## El Capitan upgrade

SDK 0.7.0 renames its product-level types and takes task handlers as objects. The worker protocol, execution behavior and execute definitions are unchanged, so tenant mappings need no change, no migration is required and execution does not depend on the order of the two upgrades. Only [provisioning and credential refresh over HTTP](tenant_administration.md#credential-discovery) need engine v0.7.0, because they read broker credentials from it. See its [migration guide](https://github.com/vsinghania/el-capitan/blob/v0.7.0/docs/sdk-0.7-migration.md).

SDK 0.6.0 adds the option that permits plain HTTP to one exact address. AgenticVerse uses it only for [local containers](local_deployment.md#plain-http-and-amqp). The task and worker contracts are unchanged, so it needs no engine upgrade. Engine v0.6.0 moves to schema 16, renames its executable to `el-capitan` and needs an acknowledgement timeout policy with a fixed name before it creates tenants. Follow its [upgrade guide](https://github.com/vsinghania/el-capitan/blob/v0.6.0/docs/configuration.md#upgrade-to-schema-16).

SDK 0.5.0 adds the request that names the tenant of an API key. Only provisioning and credential refresh over HTTP use it. The task and worker contracts are unchanged, so execution does not depend on the order of the two upgrades. The engine moves to schema 15 with its own [upgrade guide](https://github.com/vsinghania/el-capitan/blob/v0.5.0/docs/configuration.md#upgrade-to-schema-15). The rest of this section covers earlier upgrades.

SDK 0.4.0 acknowledges a broker notification after the attempt ends and gives each definition its own execution slots. It needs a longer RabbitMQ acknowledgement timeout, a database migration and a coordinated restart of AgenticVerse, but no engine upgrade. Follow the [capacity upgrade](tenant_mappings.md#upgrade-to-per-subscription-capacity). The paragraphs below cover the earlier move to SDK 0.3.0 and engine schema 14.

SDK 0.3.0 adds workflow schedule management and leaves the task, suspension and worker contracts used by AgenticVerse unchanged. AgenticVerse does not call the schedule API. The execute v1 and v2 definitions keep their IDs and content hashes, so the tenant mappings need no change and no AgenticVerse migration is required.

From schema 13, stop every engine replica, back up its PostgreSQL database, migrate, then start v0.3.0. AgenticVerse workers and coordinators can stay up or start during the outage. They retry each mapping until the engine is ready. An attempt whose lease expires during the outage follows the existing El Capitan retry policy. SDK 0.2.0 and 0.3.0 both pass the real engine suite on schemas 13 and 14, so the engine and AgenticVerse can be upgraded in either order. From schema 12 or earlier also stop the workers and coordinators, because schema 13 changes how suspension counts toward the overall deadline. Returning to schema 13 requires restoring the backup. Follow the [engine upgrade guide](https://github.com/vsinghania/el-capitan/blob/v0.3.0/docs/configuration.md#upgrade-to-schema-14).

## Worker configuration

Supply `OPENAI_API_KEY` through the worker secret environment. Without it, the worker starts with no OpenAI adapter and those runs fail permanently with `runtime_unavailable`. Use the same credential encryption settings as the API. `MCP_TOOL_TIMEOUT_MS` defaults to 10,000 ms and accepts 100–60,000 ms. Workers read [approved MCP origins](m1_control_plane.md#approved-mcp-origins) and [tool idempotency support](m1_control_plane.md#tool-idempotency-keys) from PostgreSQL, so changes apply without a restart. Deployments that used the former environment lists need the [coordinated upgrade](m1_control_plane.md#upgrade-from-environment-based-mcp-settings).

The lockfile pins `@openai/agents@0.25.0`, `openai@7.82.1` and `ajv@8.20.0`. The Agents package integrity is `sha512-oyqif6T7CNG6FnUZPk7arm/eUk0ZO/tbwHEa8o3Le00lHctmjbHl16frda4hn72Zhe66DAufb9TF/3J44o4vuQ==`. Use Node 22 and `npm ci`. The worker uses the Responses API with SDK tracing disabled, `store: false` and zero SDK and HTTP retries. Keep SDK debug logging disabled. Service spans use the existing OpenTelemetry configuration.

## Run example

Post to `/v1/runs` with the tenant Bearer key and a unique `Idempotency-Key`. The entry node receives a string directly or JSON text for other inputs. The original value remains in run detail.

```json
{
  "input": { "items": ["a", "b"] },
  "agent": {
    "kind": "inline",
    "config": {
      "runtime": { "kind": "openai_agents", "model": "gpt-4.1-mini" },
      "instructions": "Ask the counter for the count and return it.",
      "limits": { "max_attempts": 2, "attempt_timeout_ms": 45000, "run_timeout_ms": 60000, "max_model_invocations": 6 },
      "output_schema": {
        "type": "object",
        "properties": { "count": { "type": "integer" } },
        "required": ["count"],
        "additionalProperties": false
      },
      "edges": [{
        "kind": "delegation",
        "placement": "counter",
        "description": "Count items in the supplied list",
        "agent": {
          "kind": "inline",
          "config": {
            "runtime": { "kind": "openai_agents", "model": "gpt-4.1-mini" },
            "instructions": "Count the items."
          }
        }
      }]
    }
  }
}
```

The same config applies to registered versions and imported graphs. Each placement names one tool in its parent. The child receives its delegated input and its own instructions, policies and grants. The entry agent controls the final response. Native handoff, Codex and mixed-runtime graphs fail before model dispatch. The optional structured output schema supports closed objects with all fields required, arrays, strings, numbers, integers and booleans. It accepts up to 8 KiB, 100 fields and 12 JSON levels. The worker checks the result against the pinned schema and the 32 KiB run output bound.

## Scheduling and limits

The API snapshots the entry's scheduling settings before submission. `max_attempts` includes the initial attempt. It defaults to 3 and accepts 1–10. `attempt_timeout_ms` defaults to 30,000 and accepts 100–3,600,000 ms. Older `timeout_ms` values supply the attempt timeout. Supplying both names fails validation. API submissions use execute v1 with zero suspensions and 250/2,000 ms backoff. Existing El Capitan workflow tasks use their own scheduling policy. Workflow authors can read the agent version and set overrides when creating the task. Use a registered agent selector for M3 settings in external tasks because the v1 inline schema is frozen.

For API runs, optional `run_timeout_ms` accepts 100–3,600,000 ms and maps to the entry task's `task_timeout_ms`. Omission preserves the original policy shape and leaves the overall deadline unset. The outbox reuses the stored policy when a submission response is lost. A workflow author's node override controls an existing task's deadline and retries. The worker still enforces the pinned runtime limits.

El Capitan starts the [task clock](https://github.com/vsinghania/el-capitan/blob/v0.3.0/api/tasks-v1.md#overall-task-timeout) at first eligibility. Queue time, execution, recovery and backoff count. [Committed suspension](m4_sessions.md) pauses the budget. Each attempt gets the earlier of its own deadline and the overall deadline. The SDK propagates cancellation through the existing execution signal. On expiry the coordinator records engine status `failed` and, for a nonterminal run, commits `task_timeout` in run detail and the `run.failed` event. A late timeout preserves a committed local result.

| Runtime setting | Default | Maximum |
| --- | ---: | ---: |
| max_turns | 12 | 128 |
| max_agent_invocations | 32 | 128 |
| max_model_invocations | 64 | 256 |
| max_tool_invocations | 64 | 256 |
| max_input_tokens | 128,000 | 1,000,000 |
| max_output_tokens | 32,768 | 1,000,000 |
| max_total_tokens | 160,000 | 1,000,000 |

Each limit accepts positive integers. The SDK applies turns per agent execution. All other counts accumulate across retries, shared by the entry and every descendant. Each placement also consumes its own and ancestor budgets. Delegation consumes one parent tool call and one child agent invocation. The worker reserves starts synchronously before awaited intent writes. Root exhaustion fails permanently. A child limit can return a recoverable error to its parent.

Before dispatch, the worker estimates input as one token per UTF-8 byte of the serialized instructions, input history, tools and output schema, plus 32 tokens for framing. This conservative approximation can reject requests that would fit under a model-specific tokenizer. Each placement reserves the estimate and output capacity across its ancestor chain. The output cap is the smallest of 4,096 tokens, remaining output capacity and remaining total capacity after estimated input. Siblings share outstanding reservations.

The worker replaces reservations with observed usage once per response. Actual tokenization and provider overhead can still exceed the estimate. An overshoot fails the run or affected delegate. Missing usage counters stay null and prevent subsequent model requests in the affected scope. An interrupted call with no response consumes the larger of its input estimate and 32,768 tokens, plus 4,096 output tokens for budget accounting. Older records use the 32,768 input allowance. Invocation usage contains only observed values.

## Managed MCP and recovery

The worker advertises only selected tool IDs using `tool_` followed by the UUID without hyphens. Before each call it checks live availability, server state, schema, idempotency support, endpoint, origin approval, binding, tenant and subject access. It repeats the tool contract, origin approval and credential checks after recording intent and before connecting, and sends the credential that is active then. A rotated secret is picked up and a revoked or expired one blocks the call. A call rejected there is recorded as failed with `tool_unavailable`. The execution subject supplies subject credentials. Discovery identity and tenant credentials never substitute for a missing subject binding. The transport enforces egress rules, limits response bytes and closes on every exit. An explicit MCP error becomes a safe failed result. A timeout or lost response after possible dispatch becomes unknown. The SDK receives a bounded error and can decide how to proceed.

The owning tenant enables `idempotency_key_supported` only for a tool with a required string `idempotency_key` parameter and verified remote deduplication. The adapter hides this parameter and supplies the original invocation ID. A tool that requires the parameter without this opt-in is unsupported. On recovery the model can select a previous operation with `retry_of`. The worker checks the same run, placement, tool, arguments and binding before reusing the key. Each fresh action gets a new ID. Retry classification alone grants no key support. If support is disabled or reset after an invocation, the worker rejects a keyed retry and never sends it without a key.

Recovery starts a new SDK execution with the pinned graph and input. Session retries also restore earlier successful turns. Runtime instructions ask the model to review prior effects and verify uncertainty. The input contains scoped JSON facts with prior model outputs, tool calls, results, errors and invocation links. A replacement can proceed with empty facts when both durable starts and invocation rows count zero. A mismatch, unavailable history or recovery facts above 64 KiB stops execution. New reasoning can repeat external effects. A lost worker leaves unfinished invocations unknown on takeover. Every write checks the run lock, attempt and fence. Cancellation is cooperative and an already-dispatched request may still take effect.

## Inspection and streaming

Authenticated `GET /v1/runs/:id/agent-invocations`, `/tool-invocations` and `/model-invocations` accept the usual UUID cursor and page size. The tenant can inspect model-visible data. Keep prompts and tool payloads free of secrets. The recorder excludes provider metadata and headers, stores bounded request and response projections and rejects MCP responses containing the active connection credential. Invocation data remains with the run.

Use `GET /v1/runs/:id/events` with optional decimal `Last-Event-ID`. Events include a run sequence, an attempt ID and a payload. The server reads committed pages of 50, polls at 250 ms when idle, sends heartbeats and closes at terminal status or after 60 seconds. Reconnect with the last processed sequence. A disconnect leaves execution active. Treat text deltas as provisional within the attempt. Get the authoritative result from run detail.

Raw observations retain SDK event names and selected native fields when available. These include response, request, item and call references, indexes, statuses, tool names, argument byte counts, error codes and provider-reported usage. Completion events include up to eight output item summaries. Text deltas retain up to 1,024 code points. Truncation is marked. The projection excludes headers, provider metadata, diagnostic messages and tool argument bodies. The worker flushes batches at 150 ms, 32 events, 16 KiB of projected payloads or the text size bound, and before model completion. An attempt retains its first 256 raw observations. Later ones are dropped while text events, invocation records, usage and output continue. A crash can lose unflushed observations. The entry model streams. Native child executions return a completed response through the SDK's non-streaming model interface. Raw diagnostics remain internal.

## Verification

The deterministic [SDK probe](../tests/unit/openai_sdk.test.ts) uses the actual Responses adapter with a local fetch fixture. It verifies raw usage, output clamping, streaming, structured output and observed parent start, tool start, child start/end, tool end and parent end ordering. The [PostgreSQL suite](../tests/integration/openai_runtime.test.ts) exercises awaited gates, correlation, recovery, MCP and replay. Hooks provide observations. The managed model and tool wrappers enforce policy.

Run the [local checks](local_development.md) and `npm run test:el-capitan` against the isolated engine and tenants described in M2. The real engine suite uses deterministic model responses. Provision both definitions for the current suite. The [M4 guide](m4_sessions.md#verification) records the current engine results. The M3 suite passed on engine revision `a120c4bc8f961954ada7ddfa1a5e2598a59d3a51`, PostgreSQL 18.7 and RabbitMQ 4.4.1 with two mapped tenants. It checks the omitted default, unchanged execute v1 definition, replay of an explicit policy, a common deadline across retries and backoff, provider cancellation, terminal reconciliation and workflow overrides with cumulative model limits. For a paid smoke test only, supply a worker key and isolated `TEST_DATABASE_URL`, then run `OPENAI_SMOKE=1 npm run test:openai`. Override the default model with `OPENAI_SMOKE_MODEL` if needed. The smoke test uses one model call and a 64-token output limit.
