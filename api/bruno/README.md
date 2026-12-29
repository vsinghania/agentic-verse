# AgenticVerse Bruno collection

Requests for exploring the AgenticVerse HTTP API and running short smoke
sequences. The collection uses Bruno's YAML format and was tested with
Bruno CLI 4.3.0.

Most requests create durable rows. Use a disposable local database and tenant,
never a shared or production deployment.

## Setup

1. Start the API on a fresh database with the
   [local development guide](../../docs/local_development.md). Credential requests
   also need `CREDENTIAL_ENCRYPTION_KEY`. The
   [control plane guide](../../docs/m1_control_plane.md#credential-and-mcp-deployment)
   shows how to generate one.
2. From the repository root, create a customer tenant without El Capitan. Its key is
   printed once.

   ```sh
   npm --silent run tenant:provision -- customer 'Bruno development'
   ```

   Tenant Administration and MCP Egress Origins need an operator key:

   ```sh
   npm --silent run operator-key -- create --label 'Bruno'
   ```

   Two optional tenants enable more folders: a second `customer` for tenant
   isolation, and the `platform` tenant for global agents. A database
   has only one platform tenant.
3. Copy the private environment file and fill in the values you need.

   ```sh
   cp api/bruno/.env.example api/bruno/.env
   ```

   | Variable | Value |
   | --- | --- |
   | `TENANT_API_KEY` | Customer key. Required by every folder except Service. |
   | `PLATFORM_API_KEY` | Platform tenant key for Global Agents and Platform Tenant. |
   | `OPERATOR_API_KEY` | Operator key for Tenant Administration and MCP Egress Origins. |
   | `SECOND_TENANT_API_KEY` | Key of a different customer for Tenant Isolation. |
   | `MCP_SECRET`, `ROTATED_MCP_SECRET` | Any two throwaway strings without spaces. |
   | `EL_CAPITAN_TENANT_ID`, `EL_CAPITAN_API_KEY`, `EL_CAPITAN_BROKER_URL` | An unused El Capitan tenant for Tenant Administration. |

4. Open `api/bruno` in Bruno and select **Local**. If the API is not on port 3000,
   change `baseUrl`. With the [containers](../../docs/local_deployment.md), change
   `elCapitanEndpoint` to `http://el-capitan:8080`, the address the API uses.

Bruno reads `.env` from the collection directory and Git ignores it.
`environments/Local.yml` is tracked, so never type a key into it. Issued keys and
captured IDs are held in runtime variables and are not written to disk.

## Folders

Bruno uses `info.seq` metadata for ordering. Run the requests in a folder in order. Later requests use the IDs captured by
earlier ones. IDs that have not been captured are placeholders that the API rejects.

| Folder | Needs |
| --- | --- |
| Service | PostgreSQL ready. No key. |
| API Keys | Customer key. Issues and revokes its own temporary key. |
| Credentials | Customer key, credential encryption and both MCP secrets. |
| Instruction Policies | Customer key. |
| MCP Servers | Customer key and the [MCP fixture](#mcp-fixture), approved with MCP Egress Origins. |
| Tools | MCP Servers. |
| Agents | Customer key. |
| Global Agents | Customer and platform keys. |
| Runs | Agents. |
| Sessions | Agents. |
| Validation | Customer key. **Tenant Isolation** also needs Agents and the second customer key. **Platform Tenant** needs the platform key. |
| MCP Egress Origins | Operator key. Its **Manual** subfolder also needs the customer key. |
| Tenant Administration | Operator key and an [El Capitan tenant](#tenant-administration). |

Subfolders hold requests that need extra fixtures or change state you may still be
using, such as revoking a credential or disabling an agent. Run these on purpose,
after the parent folder. Bruno runs subfolders before their parent's own requests,
so avoid a recursive run without the tag filter below.

Agents use the placeholder model `bruno-fixture-model`. Runs and sessions are only
admitted: with the coordinator and worker stopped they stay `QUEUED`, attempts and
invocations are empty, and no model is called.

## Command line

Install the [Bruno CLI](https://docs.usebruno.com/bru-cli/overview) outside this
repository and run it from `api/bruno`. This baseline needs only the customer key,
credential encryption and the MCP secrets:

```sh
bru run -r --env Local --exclude-tags manual,mcp,platform,operator,isolation
```

Captured IDs last for one command, so name dependent folders together:

```sh
bru run "Agents" "Runs" "Sessions" --env Local
bru run "Agents" "Validation/Tenant Isolation" --env Local
bru run "MCP Egress Origins" "MCP Servers" "Tools" --env Local \
  --env-var mcpOrigin=http://127.0.0.1:PORT
```

Add `--env-var baseUrl=http://127.0.0.1:PORT` for another API port. Do not pass
keys this way, because process arguments are visible to other local users.

If you write a report, put it in the ignored `reports/` directory and add
`--reporter-skip-body --reporter-skip-all-headers`. Bruno masks values from `.env`,
but not a key issued during the run.

## MCP fixture

The MCP folders contact a real Streamable HTTP server. Use the repository's local
test fixture instead of a vendor service. From the repository root:

```sh
node --import tsx --input-type=module -e "
  import { mockTool, startMockMcp } from './tests/support/mock_mcp.ts';
  const fixture = await startMockMcp({ after() {} });
  const key = { type: 'string' };
  const inputSchema = { type: 'object', properties: { idempotency_key: key }, required: ['idempotency_key'] };
  fixture.setList(() => ({ tools: [mockTool('lookup'), { ...mockTool('write'), inputSchema }] }));
  console.log(fixture.origin);
"
```

It prints an origin with a new port each time. Set `mcpOrigin` to it. The API accepts
loopback origins only when started with this setting, and never in production:

```sh
MCP_ALLOW_LOOPBACK=true npm run dev
```

Then run **MCP Egress Origins** once to approve the origin, before MCP Servers.
Approving the same origin again returns 409. Approval is global, so never approve an
origin you do not control to make a request pass.

The fixture lists a plain tool and one that requires an idempotency key, which the
**Tools/Manual** opt-in needs. It accepts any credential, so it shows that a
binding resolves, not that a server enforces authentication. For **Credential
Bindings**, run Credentials in the same command with the same `mcpOrigin`.

## Tenant administration

**Provision tenant** contacts a real El Capitan engine, v0.5.0 or newer, and needs a
tenant there that is not connected yet. The [quickstart](../../docs/quickstart.md#2-create-an-el-capitan-tenant)
shows how to create one. Set `elCapitanEndpoint` to the engine as the API reaches it.
For an API on the host, start it with
credential encryption and the same endpoint:

```sh
EL_CAPITAN_ALLOWED_ENDPOINTS=http://127.0.0.1:8080 npm run dev
```

The folder ends with a replacement tenant key and the initial one revoked. Its
**Manual** subfolder changes the mapping and suspends the tenant. It uses captured IDs
and the replacement key, so run both folders in one command:

```sh
bru run "Tenant Administration" "Tenant Administration/Manual" --env Local
```

See [tenant administration](../../docs/tenant_administration.md) for errors, recovery
and the effects of suspension.

## Execution and streaming

Follow the [quickstart](../../docs/quickstart.md) to run the coordinator and worker
with El Capitan. Then set `modelName` to a model your provider key can use. Real
model calls can incur charges. Repeat **Inspect run** until the status is
`SUCCEEDED` or `FAILED`.

For **Runs/Streaming**, set `runId` to a finished run. The stream then ends at its
terminal event. For an unfinished run the server closes the stream after 60 seconds,
and Bruno shows the events only once it closes. To reconnect, send the last event ID
you processed in the `Last-Event-ID` header. Closing the client never cancels the
run. For live output, use the `curl -N` example in the quickstart.

**Resume session** matters after the active turn fails, which pauses the session. It
does not retry the failed turn. See the [session guide](../../docs/m4_sessions.md).
