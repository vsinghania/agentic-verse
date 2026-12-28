# Tenant mappings

A tenant mapping links one AgenticVerse customer tenant to its own El Capitan tenant. It holds what the coordinator and worker need to reach that tenant: the engine endpoint and API key, the RabbitMQ worker account, the pinned execute definitions and the worker concurrency.

Mappings live in the `tenant_mappings` table and are managed with the `tenant-mapping` command. Running coordinators and workers pick up changes without a restart. There is no HTTP API for them.

## What is stored

| Column | Content |
| --- | --- |
| `id` | UUIDv7 used by every command |
| `tenant_id` | The AgenticVerse customer tenant. One mapping per tenant and product |
| `target_product`, `target_tenant_id` | `el_capitan` and the El Capitan tenant ID. One mapping per El Capitan tenant |
| `status` | `active` or `disabled` |
| `configuration` | Endpoint, definition version IDs and content hashes, concurrency, optional suspension timeout. No secrets |
| `encrypted_credentials`, `encryption_key_id` | The API key and the whole broker URL, encrypted with `CREDENTIAL_ENCRYPTION_KEY` |
| `revision` | Increases by one with each change |

The encryption binds the credentials to the mapping ID, both tenant IDs, the product and the endpoint. Ciphertext copied to another row, or a row whose endpoint was edited, cannot be decrypted.

The two tenant IDs, the endpoint and an existing definition version cannot be changed. Remapping a tenant is not supported.

## Requirements

- Apply migration `0012_tenant_mappings` with `npm run db:migrate`.
- Give the command, the coordinator and the worker the same `CREDENTIAL_ENCRYPTION_KEY` and `CREDENTIAL_ENCRYPTION_KEY_ID` as the API. The coordinator did not need them before.
- `TENANT_MAPPING_REFRESH_MS` sets how often the coordinator and worker reread the mappings. The default is 5000 ms and the range is 100 to 60000 ms.

## Commands

```sh
npm --silent run tenant-mapping -- list
npm --silent run tenant-mapping -- create  [--file <path>]
npm --silent run tenant-mapping -- import  [--file <path>]
npm --silent run tenant-mapping -- rotate  <mapping_id> [--file <path>] [--revision <number>]
npm --silent run tenant-mapping -- update  <mapping_id> [--file <path>] [--revision <number>]
npm --silent run tenant-mapping -- enable  <mapping_id> [--revision <number>]
npm --silent run tenant-mapping -- disable <mapping_id> [--revision <number>]
```

Secrets are never accepted as arguments. Pipe the JSON to standard input, or use `--file` with a file that only its owner can access (`chmod 600`). The output is JSON without credentials. Errors name the invalid fields and never their values.

`--revision` makes a change conditional on the revision you last saw. Without it, the command still fails if another change lands while it runs.

| Command | Input | Effect |
| --- | --- | --- |
| `create` | One mapping | Verifies and stores it as active. Repeating the same input returns the stored mapping |
| `import` | An array of 1 to 16 mappings | Stores all of them or none. An entry that differs from its stored mapping fails the import |
| `rotate` | `{"api_key": "...", "broker_url": "..."}` | Replaces both credentials |
| `update` | `concurrency`, `session_definition` or both | Changes the concurrency, or adds the session definition if there is none |
| `disable` | None | Stops new work for the tenant. Needs neither the engine nor the encryption key |
| `enable` | None | Verifies the mapping again and resumes work |

`create` and `import` use this mapping format:

```json
{
  "tenant_id": "<AgenticVerse tenant UUID>",
  "el_capitan_tenant_id": "<El Capitan tenant ID>",
  "definition_version_id": "<execute v1 version ID>",
  "content_hash": "<execute v1 content hash>",
  "credentials": {"endpoint": "https://engine.example", "api_key": "<tenant API key>"},
  "broker_url": "amqps://<worker user>:<password>@broker.example/<vhost>",
  "concurrency": 1,
  "session_definition": {
    "definition_version_id": "<execute v2 version ID>",
    "content_hash": "<execute v2 content hash>"
  }
}
```

`concurrency` defaults to 1. `session_definition` is needed only for [external session tasks](m4_sessions.md#provisioning-and-rollout) and also accepts `suspension_timeout_ms`. Remote endpoints require HTTPS and AMQPS. HTTP and AMQP work at loopback only.

### What is verified

Before a change is stored, the command reads the execute definitions from El Capitan with the supplied API key and compares version, hash, schema and policy. `disable` skips this.

Two values are not verified:

- **The El Capitan tenant ID.** The SDK cannot tell which tenant an API key belongs to. Record the ID and the key together when you provision them.
- **The broker URL.** A wrong one is stored, and the worker then logs connection warnings and receives no tasks. Check the worker after `create` or `rotate`.

### Limits

- 16 active mappings, with a total concurrency of 32 and at most 8 each.
- 256 mappings in total, including disabled ones. Mappings are not deleted. `create` and `import` are refused beyond that.
- No two mappings share an API key, a broker user or a definition version. Disabled mappings count, because their tasks may still be running.

Every worker process runs every active mapping, so these are limits per process. They are not a global quota. Two worker replicas can run twice the concurrency of a tenant.

## Add a tenant to running roles

The coordinator and worker can already be running, even with no mappings.

1. Provision the AgenticVerse tenant and store its key safely.

   ```sh
   npm --silent run tenant:provision -- customer "Example"
   ```

2. Create the El Capitan tenant, its API key and its restricted RabbitMQ user with the [El Capitan administration guide](https://github.com/vsinghania/el-capitan/blob/v0.3.0/api/administration-v1.md).
3. Set `EL_CAPITAN_ENDPOINT` and `EL_CAPITAN_API_KEY` from your secret store and register the definitions. Keep both outputs.

   ```sh
   npm --silent run el-capitan:provision
   npm --silent run el-capitan:provision -- --sessions
   ```

4. Write the mapping to a file that only you can access, create it, then delete the file.

   ```sh
   npm --silent run tenant-mapping -- create --file /secure/path/mapping.json
   ```

5. Within the refresh interval the coordinator logs `Tenant mapping loaded` and each worker logs `Tenant worker started`, both with the `mapping_id` and `revision`. Runs that were already queued for the tenant are dispatched.

The [quickstart](quickstart.md) shows the same steps for one local tenant.

## How changes take effect

Every process rereads the mappings on its own timer. A change is eventual, bounded by the refresh interval plus the drain. Nothing recalls work that is already running.

**Disable.** The coordinator checks the mapping in the database immediately before each submission and each session resume, so it starts nothing new once the change is committed. A request already on its way can still arrive. Workers stop taking tasks at their next refresh. Attempts already running may finish, and the coordinator keeps observing tasks it submitted. Queued runs stay `QUEUED` and suspended session turns stay suspended until the mapping is enabled.

A worker can still claim a task between the change and its next refresh. That task runs normally, and the worker then stops taking more. It is not refused, because El Capitan counts every returned task as a used attempt and offers no way to hand one back. Disabling a mapping therefore never fails a task, even with `max_attempts` of 1.

Disabling the AgenticVerse *tenant* is different, because the tenant has lost its access. Workers stop in the same way, but a task claimed in that window fails permanently and does not run.

**Rotate.** Each worker drains and then starts again with the new credentials. The coordinator switches at its next refresh. Keep the old API key and broker user valid until every worker has logged `Tenant worker started` with the new revision, then revoke them. A submission with an unknown result is repeated with the new key and the same idempotency key, so it does not create a second run.

**Update.** Works like a rotation. A task assigned to the previous worker still runs.

After any of these changes, running attempts have up to five minutes to finish, which is the longest drain the El Capitan SDK allows. The tenant's next worker in that process starts only when they are done, so a long attempt delays new work for that tenant and no other. An attempt that needs more than five minutes is aborted, which uses up one attempt. Wait for such runs to finish before you change their mapping.

Stopping the process is limited separately. Running attempts then have `SHUTDOWN_TIMEOUT_MS` minus one second.

## When something is unavailable

| Situation | Behavior |
| --- | --- |
| No mappings | Both roles stay up and idle. The coordinator warns `Pending runs have no El Capitan tenant mapping` |
| Missing or wrong encryption key, or an altered row | `Tenant mapping could not be read`. That tenant is skipped |
| Rejected API key, wrong definition or unreachable engine | `Tenant worker was unavailable` or `Tenant mapping could not be verified`, with a reason. That tenant is retried with a delay that grows to 60 seconds |
| AgenticVerse database unavailable | Every worker stops taking tasks and drains. Work resumes after the next successful read |

One tenant's failure does not stop the others. An unexpected error, such as a programming defect, still stops the process with status 1.

An unreadable mapping can be repaired with `rotate` or taken out of use with `disable`. Until it is repaired, commands that change other mappings fail, because the uniqueness rules cannot be checked.

### Encryption key limits

There is one encryption key, shared with the provider and MCP credentials, and no command that re-encrypts stored values. **Back the key up. With two or more mappings, a lost or replaced key cannot be repaired with these commands.** Every mapping becomes unreadable at once, and `rotate` on one is refused because the others cannot be checked. Only restoring the original key makes them usable again. `disable` still works.

With a single mapping, `rotate` under the new key repairs it.

## Move from `EL_CAPITAN_TENANTS`

The coordinator, the worker and the API no longer start while `EL_CAPITAN_TENANTS` is set. The error names the setting and not its value.

1. Back up PostgreSQL. Get the current value from the worker's secret configuration. The coordinator's copy may have no `broker_url`, which is now required.
2. Apply the migration. The previous release ignores the new table and can keep running.
3. Import the value with the new release. The command ignores the variable in its own environment, so it can still be set.

   ```sh
   printf '%s' "$EL_CAPITAN_TENANTS" | npm --silent run tenant-mapping -- import
   npm --silent run tenant-mapping -- list
   ```

   The import changes nothing in El Capitan. Running it again is safe.
4. Stop every old coordinator and worker. They do not read the table, so a disabled or rotated mapping would have no effect on them.
5. Remove `EL_CAPITAN_TENANTS` from every role, give the coordinator the encryption key, and start the new release. Existing runs, sessions and dispatch records are unchanged and continue.
6. Remove the old value from your secret store once you no longer need to roll back.

To roll back, stop the new coordinators and workers, restore `EL_CAPITAN_TENANTS` and start the previous release. Update the old value first with every change made since the import: rotated credentials, added tenants and disabled mappings. The previous release ignores the table, so leave it in place.

## Outside this feature

- The mapping table does not add runtimes. The [runtime registry](architecture.md#runtime-registry) is still a fixed set of adapters, there is no Codex adapter, and a run stays on one runtime.
- Other products are not supported yet. `el_capitan` is the only accepted `target_product`.
