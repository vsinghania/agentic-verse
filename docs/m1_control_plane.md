# M1 control plane

## Tenants and keys

Operators create customer tenants over HTTP, as described in [tenant administration](tenant_administration.md). That guide also covers operator keys, suspension and the `/v1/admin` routes. This guide covers the API that a tenant uses with its own key.

Business requests use exactly one `Authorization: Bearer <key>` header over TLS. Active keys have full authority for their tenant. Keep them on a trusted backend. The authenticated tenant comes from the key. A subject's external reference is a caller-assigned execution identity within that tenant. Subject credential creation resolves it to a stable ID.

For a local smoke test, load a previously issued key into `AGENTICVERSE_API_KEY` through your secrets workflow. This command supplies the header to curl through stdin.

```sh
printf 'header = "Authorization: Bearer %s"\n' "$AGENTICVERSE_API_KEY" |
  curl --silent --show-error --config - 'http://127.0.0.1:3000/v1/api-keys?limit=1'
```

Key issuance returns the new key once. Rotate by creating a replacement, switching the caller, and revoking the old ID. Issuance accepts `label` and an optional future `expires_at` in UTC ISO 8601. Key list and revocation return key metadata.

A suspended tenant gets HTTP 403 `tenant_suspended` from every route.

### Platform tenant

The single platform tenant owns the [global agents](#agents-policies-and-version-selection). Its key is an ordinary tenant key with no operator rights. Create it once with database access:

```sh
npm --silent run tenant:provision -- platform 'Global registry'
```

The command prints one JSON line with `tenant_id`, `key_id` and the new `api_key`. Capture it directly into a secrets workflow. `tenant:provision -- customer <name>` creates a customer tenant without an El Capitan mapping. It is meant for local control-plane work, for [adopting existing definitions](tenant_mappings.md#adopt-or-repair-with-the-command) and for engines older than v0.5.0.

## Credential and MCP deployment

Set `CREDENTIAL_ENCRYPTION_KEY` to a random 32-byte base64url value from your secret manager and choose a `CREDENTIAL_ENCRYPTION_KEY_ID` for it. To generate key material for a local secret store, use `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"`. Maintain the key separately from database backups. Existing encrypted credentials require the same key and identifier. Static credential rotation changes the secret in its current row. Migrating the deployment encryption key requires re-provisioning or an explicit re-encryption procedure. Missing encryption configuration disables credential creation and secret resolution.

Credential creation accepts `binding_key`, `mechanism`, `allowed_origin`, `secret`, optional `expires_at`, and optional `subject_external_ref`. Mechanisms are `bearer` and `api_key`. The API key mechanism supports `header_name` values `x-api-key` (default) and `api-key`. Rotation accepts `secret` and optionally `expires_at`. A null expiry clears it. Revocation and expiry block subsequent connection resolution. Metadata responses omit encryption and secret material. Scope uniqueness includes revoked rows. Revoking a record reserves its existing logical binding, so recreating or rotating it returns 409. Whether to permit re-provisioning after revocation, and how existing server bindings would follow a replacement, remains a design decision.

### Approved MCP origins

AgenticVerse contacts an MCP server only when its exact origin is enabled in the operator-managed registry. The registry starts empty and denies every MCP connection. The API and workers read it from PostgreSQL before each discovery, when preparing a tool call and again immediately before connecting. Approvals and revocations therefore apply to every replica without a restart. An unavailable registry also denies the connection.

Only an [operator key](tenant_administration.md#operator-keys) can create, list or change approvals. Tenant keys, including the platform tenant's, receive HTTP 401. Approval is global and says which operators the deployment trusts. It grants no access to another tenant's servers, tools or credentials.

An origin is a scheme, host and optional non-default port, such as `https://mcp.example.com` or `https://mcp.example.com:8443`. It must be in canonical form, up to 512 characters. Wildcards, paths, trailing slashes, query strings, fragments and user information are rejected. An origin cannot be edited or deleted. Disable it with `{"enabled":false}` and approve a different origin as a new entry. Creating an origin that already exists returns HTTP 409, even when it is disabled.

Disabling an origin blocks later discovery, refresh, reactivation and tool calls for servers already registered there. Their records stay in place. A call already in flight can still complete and take effect.

Approval never bypasses the other egress rules. HTTPS endpoints use certificate validation and DNS answers checked at socket connection. Redirects, non-public IP destinations, endpoint query strings, fragments and embedded user information are rejected. Private and cluster-internal MCP endpoints are unsupported. Restrict network egress additionally in deployments that route nominally public addresses to internal services. A development or test process can use a literal loopback origin when it sets `MCP_ALLOW_LOOPBACK=true` and that exact origin is approved. Production ignores the setting and rejects loopback origins even if one is stored.

`MCP_DISCOVERY_TIMEOUT_MS` bounds discovery. It defaults to 5,000 ms and accepts 100–10,000 ms.

### Configure a server and its tools

These examples read an operator key from `OPERATOR_API_KEY` and the owning tenant's key from `TENANT_API_KEY`. Load both through your secrets workflow. The helper supplies the header through stdin.

```sh
base=http://127.0.0.1:3000/v1
call() {
  local key="$1"; shift
  printf 'header = "Authorization: Bearer %s"\n' "$key" |
    curl -fsS --config - -H 'Content-Type: application/json' "$@"
}

# Operator: approve the server's exact origin.
call "$OPERATOR_API_KEY" "$base/admin/mcp-egress-origins" -d '{"origin":"https://mcp.example.com"}'

# Owning tenant: register the server and list its tools.
call "$TENANT_API_KEY" "$base/mcp-servers" -d '{"name":"Example","endpoint_url":"https://mcp.example.com/mcp"}'
call "$TENANT_API_KEY" "$base/mcp-servers/<server-id>/tools"

# Owning tenant: attest that this tool deduplicates by idempotency key.
call "$TENANT_API_KEY" -X PATCH "$base/tools/<tool-id>" -d '{"idempotency_key_supported":true}'

# Operator: revoke the origin.
call "$OPERATOR_API_KEY" -X PATCH "$base/admin/mcp-egress-origins/<origin-id>" -d '{"enabled":false}'
```

### Server registration

Registration accepts `name`, `endpoint_url` and an optional `auth` object.

| Scope | Additional fields |
|---|---|
| `none` (default) | None |
| `tenant` | `credential_id`, `mechanism` |
| `subject` | `discovery_subject_id`, `binding_key`, `mechanism` |

The credential must match the mechanism and exact endpoint origin. Subject discovery resolves only the selected subject's credential. A server has one catalogue for its discovery identity. Use subject authentication only with servers whose catalogue is suitable for shared tenant metadata. Later execution must authorize each tool and resolve credentials for the actual execution subject.

The pinned TypeScript SDK uses Streamable HTTP to initialize and list tools. Discovery is bounded to eight concurrent operations per process, 16 pages, 256 tools, 1 MiB per response, 2 MiB per catalogue and 32 KiB per schema. Successful registration persists the first complete catalogue and revision. Changing endpoint or authentication requires successful rediscovery. Failed discovery preserves the previous revision and catalogue. Stale refreshes return HTTP 409. Disabling a server through `PATCH` with `status: "disabled"` suspends refresh and marks its tools effectively disabled. Setting `status: "active"` requires successful rediscovery. Tool IDs survive disappearance and reappearance. Tool management accepts `enabled`, `retry_safety` (`read_only`, `idempotent`, `non_idempotent`, `unknown`) and `idempotency_key_supported`. Tool status is `available`, `unavailable` or `disabled`. [MCP tools specification](https://modelcontextprotocol.io/specification/latest/server/tools) · [OWASP SSRF prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)

### Tool idempotency keys

`idempotency_key_supported` defaults to false for every tool. By setting it to true, the owning tenant attests that the remote tool honors a stable key and deduplicates repeated operations. AgenticVerse supplies and reuses the key. The remote implementation is responsible for deduplication, so effects are not guaranteed to happen exactly once.

The setting is independent of `retry_safety`, which only classifies behavior. Remote schemas, MCP annotations and agent configuration never enable it. Enabling requires an MCP tool whose supported input schema lists a string `idempotency_key` property as required and does not declare the reserved `retry_of` property. Any other contract returns HTTP 400. Disabling is always allowed. A tool that requires `idempotency_key` cannot run until its owner enables the setting.

Refreshing an unchanged contract keeps the setting. A changed input schema resets that tool. A changed endpoint or authentication binding resets every tool of the server. Rotating a credential's secret does not. After a reset, verify the new contract and enable the setting again. If the server changes while an enable request is being validated, the request returns HTTP 409. Workers read the setting before each call.

## Agents, policies and version selection

An agent create body contains `name`, optional `description` and `config`. Version publication takes `config` and atomically advances the default. Metadata edits use `name` and `description`. Instruction policies accept `name`, `instructions` and `enabled` (default true). Disabling a policy blocks new pins that reference it.

```json
{
  "name": "Research assistant",
  "config": {
    "runtime": { "kind": "openai_agents", "model": "example-model" },
    "instructions": "Summarize the supplied source material.",
    "tools": [],
    "instruction_policy_ids": [],
    "edges": [],
    "limits": { "max_turns": 8, "timeout_ms": 20000 }
  }
}
```

The `openai_agents` runtime shape accepts an optional `temperature`. The `codex` runtime shape accepts optional `reasoning_effort` of `low`, `medium` or `high`. See the [M3 guide](m3_execution.md) for OpenAI execution, scheduling defaults and runtime limits.

Each permission is `{ "tool_id": "<tenant tool UUID>", "permission": "allow" }`. Omitted tools have no grant. Each edge has a unique `placement` within its parent, a `kind` of `handoff` or `delegation`, and an `agent` selector. Use `{ "kind": "registered", "scope": "local", "id": "<UUID>", "version": 1 }` for a registered agent (`scope` defaults to `local` and omitted `version` resolves the default), or `{ "kind": "inline", "config": { ... } }` for an inline agent. Handoffs require the same runtime. Bounded cycles are supported for registered OpenAI Agents handoff paths. Resolution retains distinct node placements and pins instruction text and immutable agent version IDs. Tool definitions and security checks stay live.

Platform tenant keys publish global agents through the regular agent routes. Customers can browse the registry. Graph resolution with `scope: "global"` imports a portable definition and its transitive exact dependencies into the customer's tenant. For M1 portable definitions exclude tool and instruction policy IDs throughout the graph. There is no automatic binding by name. Existing copies retain their local defaults. An explicit upgrade takes `{ "source_version": 2 }`, advances that local agent, and preserves previous versions and transitive dependency defaults. If an exact source version already exists because of a dependency import, upgrade can select that existing local version. After local-authored configuration becomes the default, an upgrade must choose a source ordinal higher than any already imported for that agent.

Run admission uses the internal graph resolver to pin an immutable graph.

## HTTP routes

All paths below use the `/v1` base. Collection responses return `items` and a nullable `next_cursor`. Use the cursor as `after` on the next request. The default `limit` is 25 and the maximum is 100. Treat returned cursors as opaque continuation values. Entity lists order by UUID and new IDs are UUIDv7. This gives approximate time order for new IDs. Version lists use ordinal cursors and historical UUIDv4 values remain valid. The JSON body limit is 256 KiB.

| Resource | Routes |
|---|---|
| Tenant keys | `GET /api-keys`, `POST /api-keys`, `POST /api-keys/:id/revoke` |
| Credentials | `GET /credentials`, `POST /credentials`, `GET /credentials/:id`, `PATCH /credentials/:id`, `POST /credentials/:id/revoke` |
| Instruction policies | `GET /instruction-policies`, `POST /instruction-policies`, `GET /instruction-policies/:id`, `PATCH /instruction-policies/:id` |
| MCP servers | `GET /mcp-servers`, `POST /mcp-servers`, `GET /mcp-servers/:id`, `PATCH /mcp-servers/:id`, `GET /mcp-servers/:id/tools`, `POST /mcp-servers/:id/refresh` |
| Tools | `GET /tools` (optional `mcp_server_id`), `GET /tools/:id`, `PATCH /tools/:id` |
| Agents | `GET /agents`, `POST /agents`, `GET /agents/:id`, `PATCH /agents/:id`, `POST /agents/:id/disable`, `POST /agents/:id/upgrade` |
| Agent versions | `GET /agents/:id/versions`, `POST /agents/:id/versions`, `GET /agents/:id/versions/:version` |
| Global registry | `GET /global-agents`, `GET /global-agents/:id` |

Operator routes are listed in [tenant administration](tenant_administration.md#routes).

Creation and version publication return HTTP 201. Reads, updates, revocations and upgrade return HTTP 200. Errors use `{"error":{"code":"invalid_input","message":"Invalid request"}}` with HTTP 400 for invalid input, 401 for invalid tenant credentials, 403 for a forbidden operation or a suspended tenant, 404 for missing or inaccessible resources, 409 for state conflicts, and 502 or 503 for discovery or upstream availability errors. Operational `/healthz` and `/readyz` retain their M0 behavior.

## Upgrade from environment-based MCP settings

Migration `0011_mcp_registry_config` adds the origin registry and the `idempotency_key_supported` column. It replaces the `MCP_ALLOWED_ORIGINS` and `MCP_IDEMPOTENT_TOOL_IDS` environment settings. The migration imports nothing from them: the registry starts empty and every tool starts with key support off. A process that still has a value in either setting exits at startup and names the setting.

This is a coordinated upgrade. Do not run old and new replicas together, because old workers would keep enforcing their environment lists.

1. Record the current origin list and the opted-in tool UUIDs with the tenant that owns each one. Back up PostgreSQL. Stop every API, coordinator and worker replica.
2. Run `npm run db:migrate`. Remove both retired settings from every role. Start only the new API. Create an [operator key](tenant_administration.md#operator-keys) if there is none.
3. Approve each origin you still trust with the operator key. An existing server registration is not a reason to approve its origin. Then verify each tool's current remote contract and enable `idempotency_key_supported` with its owning tenant's key.
4. List the approvals and tools to confirm them. Start the new coordinators and workers. Check discovery and one invocation against a safe test MCP server.

Until step 3 is complete, MCP calls are denied and tools that require a key cannot run. Existing servers, tools, IDs, invocations and recovery facts are preserved. A recovering run can reuse an earlier operation once the same tool contract is enabled again.

To roll back, stop every replica first. The previous release ignores the added table and column, but assess any later migrations and data before restoring it. Restore its environment lists together with its runtime. Neither version falls back to the other's settings.
