# AgenticVerse Bruno collection

Every operation of the HTTP API, and test scenarios with fixed inputs and assertions. The collection uses Bruno's YAML format and is tested with Bruno CLI 4.3.0.

| Section | Purpose | How to run it |
| --- | --- | --- |
| **API** | One request per operation, by domain. Edit the inputs and send it. | One request at a time |
| **Tests** | Scenarios that create their own data and check the results. | One whole folder at a time |

Most requests create rows that no route deletes. Use a disposable local database, never a shared or production deployment.

## Setup

1. Start the API [on the host](../../docs/local_development.md) or [in containers](../../docs/local_deployment.md). Both serve `http://127.0.0.1:3000`.
2. Create a customer tenant and an operator key. Each key is printed once.

   ```sh
   npm --silent run tenant:provision -- customer 'Bruno'
   npm --silent run operator-key -- create --label 'Bruno'
   ```

   With containers, put `docker compose run --rm -T tools` in front of each command.
3. Run `cp api/bruno/.env.example api/bruno/.env` and set `TENANT_API_KEY` and `OPERATOR_API_KEY`. The comments in the file say which requests need the other values.
4. Open `api/bruno` in Bruno and select **Local**. Change `baseUrl` if the API uses another port.

Git ignores `.env`. `environments/Local.yml` is tracked, so never type a key into it.

The tenant created by the CLI has no El Capitan mapping. Its runs stay `QUEUED`. Use a distinct disposable `TEST_TENANT_API_KEY` for test scenarios; never use a mapped interactive tenant for admission tests. The fixture creates separate identities for you.

## API section

- **Inputs** are in the request itself. The model, for example, is a field of each agent body. Optional query parameters and headers are listed but switched off.
- **IDs** are captured when a request succeeds. Send **Create agent** and then **Get agent**. To use another resource, type its ID into the path parameter. Without either, the API refuses the literal `{{agentId}}`.
- **Retries** are safe where a request has an `Idempotency-Key`. Send it again unchanged after a timeout or a lost response and it returns the first result. Change the key for a new operation. A changed body with an old key returns 409.
- **Destructive requests**, which revoke, disable, rotate or suspend something, work when you send them yourself. A folder or CLI run skips them unless `.env` has `ALLOW_DESTRUCTIVE_RUNS=true`.

Some domains build on others:

| Folder | Send first |
| --- | --- |
| MCP Servers | **MCP Egress Origins / Approve origin**, and **Credentials** for the credential variants |
| Tools | **MCP Servers / List server tools** |
| Agents / Create agent with tool and policy | **Tools** and **Instruction Policies** |
| Runs, Sessions | **Agents / Create agent** |

The API accepts the `codex` runtime and `handoff` edges, but no worker can execute them. The folder has no examples of them.

### Provisioning a tenant

The provisioning request needs only `PROVISION_EL_CAPITAN_API_KEY`. The key must belong to an El Capitan tenant that is not connected yet and must have the right `can_read_broker_credentials`, because the API reads the tenant ID and the broker credentials with it. The [quickstart](../../docs/quickstart.md#2-create-an-el-capitan-tenant) shows how to create one.

The API connects to the engine in its own `EL_CAPITAN_ENDPOINT` setting:

| API runs | `EL_CAPITAN_ENDPOINT` |
| --- | --- |
| In containers, on `dark-platform` | Already set to `http://el-capitan:8080` |
| On the host | Set it to `http://127.0.0.1:8080`, also in `EL_CAPITAN_ALLOWED_ENDPOINTS` |

For another engine, add `endpoint` to `el_capitan` in the body. It is the address that the API uses, not Bruno, and must be in `EL_CAPITAN_ALLOWED_ENDPOINTS`.

**Provision tenant** returns 201 with the tenant key, once. A replay returns 200 without the key. If the first response was lost, replay it, send **Issue tenant key** and revoke the lost key. For another tenant, change the key and the `Idempotency-Key`.

**Rotate mapping credentials** replaces the API key with `ROTATE_EL_CAPITAN_API_KEY`. **Refresh broker credentials** keeps the stored key. Send it after a broker rotation in El Capitan. Both read the current broker credentials from El Capitan and never rotate them there. See [tenant administration](../../docs/tenant_administration.md) for errors and recovery.

A run of a tenant with a mapping calls the model in its configuration. This can incur charges.

## Test scenarios

Run a scenario as a whole, because its requests depend on each other. Each one can be repeated, except **Tenant Lifecycle**.

| Scenario | Needs besides `TEST_TENANT_API_KEY` | Opt-in |
| --- | --- | --- |
| Smoke, Validation, Idempotency | Test fixture | No |
| API Key Lifecycle | Nothing | No |
| Pagination | Test fixture and `TEST_MCP_SECRET` | No |
| Credential Lifecycle | `TEST_MCP_SECRET`, `TEST_ROTATED_MCP_SECRET` and credential encryption | No |
| MCP Lifecycle | The secrets above, `OPERATOR_API_KEY` and the [MCP fixture](#mcp-fixture) | Yes |
| Global Agent Lifecycle | `PLATFORM_API_KEY` | Yes |
| Tenant Isolation | Test fixture, `SECOND_TENANT_API_KEY`, `PLATFORM_API_KEY`, `OPERATOR_API_KEY` | Yes |
| Tenant Lifecycle | `OPERATOR_API_KEY`, `TEST_EL_CAPITAN_API_KEY` of an El Capitan tenant that was never connected, and `TEST_NEW_EL_CAPITAN_API_KEY`. The API needs `EL_CAPITAN_ENDPOINT`. Without the [test fixture](#test-fixture), exclude the tag `execution`. | Yes |
| Execution, Session Lifecycle | The [test fixture](#test-fixture) | Yes |

Scenarios that submit runs (including Validation) require `BRUNO_ADMISSION_FIXTURE=true`, set automatically by `npm run bruno:fixture`. Outside the fixture, folder/CLI runs skip those scenarios and individual requests refuse to run. Tenant Lifecycle's non-execution requests can still run against a disposable real deployment; its execution-tagged requests require the fixture. Do not enable this marker against a live deployment.

The destructive opt-in is `ALLOW_DESTRUCTIVE_RUNS=true` in `.env`. Without it, a folder or CLI run skips the scenario. A second customer and the platform tenant come from `tenant:provision -- customer <name>` and `tenant:provision -- platform <name>`. A database has one platform tenant.

### Command line

Install the [Bruno CLI](https://docs.usebruno.com/bru-cli/overview) 4.3.0 outside this repository. Run admission scenarios from the temporary collection printed by `npm run bruno:fixture`; run the non-execution tenant lifecycle against a disposable deployment from `api/bruno`:

```sh
# In the temporary fixture collection:
bru run "Tests/Smoke" "Tests/Validation" "Tests/Idempotency" --env Local
# In api/bruno, against a disposable deployment:
bru run "Tests/Tenant Lifecycle" --env Local --exclude-tags execution
```

Add `--env-var baseUrl=http://127.0.0.1:PORT` for another port. Never pass a key this way, because other local users can read process arguments.

Write reports only to the ignored `reports/` directory, with `--reporter-skip-body --reporter-skip-all-headers`. Bruno masks values from `.env`, but not a key that was issued during the run.

### Test fixture

```sh
TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/postgres npm run bruno:fixture
```

It starts a complete API with a new database, all tenants, an MCP server, a stand-in for El Capitan and a scripted model. No provider is called. It prints the path of a copy of the collection that is ready to run. Open the copy in Bruno or run the CLI in it. Ctrl+C deletes the copy and the database.

`npm run test:bruno` uses the same fixture to run every scenario twice and every API request, with Bruno CLI 4.3.0 from npm. Set `BRUNO_CLI_PATH` to use an installed `bru`. It takes about a minute and is not part of CI. The database role needs permission to create databases.

The fixture does not run El Capitan itself. `npm run test:el-capitan` covers the [real engine](../../docs/m2_execution.md).

### MCP fixture

The MCP requests contact a real Streamable HTTP server. This one lists the tools `lookup` and `write`, and only `write` supports idempotency keys. It accepts any credential, so it shows that a binding resolves, not that a server checks it.

For an API on the host:

```sh
npm run bruno:mcp
MCP_ALLOW_LOOPBACK=true npm run dev
```

For the containers, after `make up`:

```sh
docker compose -f compose.yaml -f api/bruno/compose.mcp_fixture.yaml up --detach --wait mcp-fixture
```

The fixture joins the network namespace of the API container, because loopback there is not the loopback of the host. No port is published. The command restarts the API with `MCP_ALLOW_LOOPBACK=true`, and `make up` removes both again. The worker container does not reach the fixture, so its tools can be discovered but not called there.

In both cases set `MCP_FIXTURE_ORIGIN=http://127.0.0.1:4100` in `.env`. The loopback setting does not approve an origin, and production refuses it. **MCP Lifecycle** approves the origin itself. For the API section, use the same origin in **Approve origin**, in the credential bodies and, with `/mcp`, in the folder variable `mcpEndpointUrl` of **MCP Servers**.

## Streaming

Bruno shows an event stream only when it ends. That is at the terminal event, or after 60 seconds for an unfinished run. To continue a stream, enable `Last-Event-ID` in **Stream events**. For live output, use the `curl -N` example in the [quickstart](../../docs/quickstart.md).

## Changing the collection

`npm test` compares the collection with the registered routes and their schemas. It reports a missing operation, an invalid body, a wrong status, a cursor without a next-page test, an unused or undefined variable, a duplicate `seq` and a destructive request without its tag.

Bruno scripts can set only runtime, environment and collection variables. Folder and request variables are read-only for them. Captures are therefore runtime variables, which are shared by the whole run and never written to disk. To keep them apart:

- The API section names a capture after its domain, such as `agentId`.
- A scenario gives all its captures one prefix, and its first request deletes them.
- A value that one folder shares is a folder variable. Only the URL and the two main keys are in **Local**.

Bruno runs the subfolders of a folder before its requests, and orders each group by `seq`. Neither section mixes the two.
