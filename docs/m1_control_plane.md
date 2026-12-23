# M1 control plane

## Tenant provisioning

Run explicit migrations before serving control-plane requests. Operators with AgenticVerse database access can provision customer tenants or the single reserved platform tenant. A successful command creates the tenant and its initial key in one transaction. Its stdout contains one JSON line with `tenant_id`, `key_id` and the new `api_key`. Capture it directly into a secrets workflow. The command takes the tenant kind and display name as arguments.

```sh
npm run db:migrate
npm --silent run tenant:provision -- customer 'Development tenant'
npm --silent run tenant:provision -- platform 'Global registry'
```

Business requests use exactly one `Authorization: Bearer <key>` header over TLS. Active keys have full authority for their tenant. Keep them on a trusted backend. The authenticated tenant comes from the key. A subject's external reference is a caller-assigned execution identity within that tenant. Subject credential creation resolves it to a stable ID.

For a local smoke test, load a previously issued key into `AGENTICVERSE_API_KEY` through your secrets workflow. This command supplies the header to curl through stdin.

```sh
printf 'header = "Authorization: Bearer %s"\n' "$AGENTICVERSE_API_KEY" |
  curl --silent --show-error --config - 'http://127.0.0.1:3000/v1/api-keys?limit=1'
```

Key issuance returns the new key once. Rotate by creating a replacement, switching the caller, and revoking the old ID. Issuance accepts `label` and an optional future `expires_at` in UTC ISO 8601. Key list and revocation return key metadata.

## Credential and MCP deployment

Set `CREDENTIAL_ENCRYPTION_KEY` to a random 32-byte base64url value from your secret manager and choose a `CREDENTIAL_ENCRYPTION_KEY_ID` for it. To generate key material for a local secret store, use `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"`. Maintain the key separately from database backups. Existing encrypted credentials require the same key and identifier. Static credential rotation changes the secret in its current row. Migrating the deployment encryption key requires re-provisioning or an explicit re-encryption procedure. Missing encryption configuration disables credential creation and secret resolution.

Credential creation accepts `binding_key`, `mechanism`, `allowed_origin`, `secret`, optional `expires_at`, and optional `subject_external_ref`. Mechanisms are `bearer` and `api_key`. The API key mechanism supports `header_name` values `x-api-key` (default) and `api-key`. Rotation accepts `secret` and optionally `expires_at`. A null expiry clears it. Revocation and expiry block subsequent connection resolution. Metadata responses omit encryption and secret material. Scope uniqueness includes revoked rows. Revoking a record reserves its existing logical binding, so recreating or rotating it returns 409. Whether to permit re-provisioning after revocation, and how existing server bindings would follow a replacement, remains a design decision.

Set `MCP_ALLOWED_ORIGINS` to exact comma-separated origins of trusted MCP operators. HTTPS endpoints use certificate validation and DNS answers checked at socket connection. Redirects, non-public IP destinations, endpoint query strings, fragments and embedded user information are rejected. Restrict network egress additionally in deployments that route nominally public addresses to internal services. A development or test process can explicitly opt into literal loopback origins using `MCP_ALLOW_LOOPBACK=true` and an exact origin in the allowlist. The default allowlist is empty. The discovery deadline defaults to 5,000 ms.

Registration accepts `name`, `endpoint_url` and an optional `auth` object.

| Scope | Additional fields |
|---|---|
| `none` (default) | None |
| `tenant` | `credential_id`, `mechanism` |
| `subject` | `discovery_subject_id`, `binding_key`, `mechanism` |

The credential must match the mechanism and exact endpoint origin. Subject discovery resolves only the selected subject's credential. A server has one catalogue for its discovery identity. Use subject authentication only with servers whose catalogue is suitable for shared tenant metadata. Later execution must authorize each tool and resolve credentials for the actual execution subject.

The pinned TypeScript SDK uses Streamable HTTP to initialize and list tools. Discovery is bounded to eight concurrent operations per process, 16 pages, 256 tools, 1 MiB per response, 2 MiB per catalogue and 32 KiB per schema. Successful registration persists the first complete catalogue and revision. Changing endpoint or authentication requires successful rediscovery. Failed discovery preserves the previous revision and catalogue. Stale refreshes return HTTP 409. Disabling a server through `PATCH` with `status: "disabled"` suspends refresh and marks its tools effectively disabled. Setting `status: "active"` requires successful rediscovery. Tool IDs survive disappearance and reappearance. Tool management accepts `enabled` and `retry_safety` (`read_only`, `idempotent`, `non_idempotent`, `unknown`). Tool status is `available`, `unavailable` or `disabled`. [MCP tools specification](https://modelcontextprotocol.io/specification/latest/server/tools) · [OWASP SSRF prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)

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

The `openai_agents` runtime shape accepts an optional `temperature`. The `codex` runtime shape accepts optional `reasoning_effort` of `low`, `medium` or `high`. These are configuration contracts. Runtime adapters arrive in later milestones.

Each permission is `{ "tool_id": "<tenant tool UUID>", "permission": "allow" }`. Omitted tools have no grant. Each edge has a unique `placement` within its parent, a `kind` of `handoff` or `delegation`, and an `agent` selector. Use `{ "kind": "registered", "scope": "local", "id": "<UUID>", "version": 1 }` for a registered agent (`scope` defaults to `local` and omitted `version` resolves the default), or `{ "kind": "inline", "config": { ... } }` for an inline agent. Handoffs require the same runtime. Bounded cycles are supported for registered OpenAI Agents handoff paths. Resolution retains distinct node placements and pins instruction text and immutable agent version IDs. Tool definitions and security checks stay live.

Platform tenant keys publish global agents through the regular agent routes. Customers can browse the registry. Graph resolution with `scope: "global"` imports a portable definition and its transitive exact dependencies into the customer's tenant. For M1 portable definitions exclude tool and instruction policy IDs throughout the graph. There is no automatic binding by name. Existing copies retain their local defaults. An explicit upgrade takes `{ "source_version": 2 }`, advances that local agent, and preserves previous versions and transitive dependency defaults. If an exact source version already exists because of a dependency import, upgrade can select that existing local version. After local-authored configuration becomes the default, an upgrade must choose a source ordinal higher than any already imported for that agent.

The M1 graph resolver is an internal service operation. The integration tests call it directly. Session or run admission will call it in later milestones.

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

Creation and version publication return HTTP 201. Reads, updates, revocations and upgrade return HTTP 200. Errors use `{"error":{"code":"invalid_input","message":"Invalid request"}}` with HTTP 400 for invalid input, 401 for invalid tenant credentials, 403 for a forbidden operation, 404 for missing or inaccessible resources, 409 for state conflicts, and 502 or 503 for discovery or upstream availability errors. Operational `/healthz` and `/readyz` retain their M0 behavior.
