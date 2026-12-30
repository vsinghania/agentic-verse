# Tenant mappings

A tenant mapping links one AgenticVerse customer tenant to its own El Capitan tenant. It holds what the coordinator and worker need to reach that tenant: the engine endpoint and API key, the RabbitMQ worker account, the pinned execute definitions and the number of execution slots for each definition.

Mappings live in the `tenant_mappings` table. New customers get theirs when an operator [provisions the tenant over HTTP](tenant_administration.md#provision-a-tenant), and the same API rotates, changes, enables and disables it. The [`tenant-mapping` command](#commands) works directly on the database and remains for adoption, import and repair. Running coordinators and workers pick up changes without a restart.

## What is stored

| Column | Content |
| --- | --- |
| `id` | UUIDv7 used by every command |
| `tenant_id` | The AgenticVerse customer tenant. One mapping per tenant and product |
| `target_product`, `target_tenant_id` | `el_capitan` and the El Capitan tenant ID. One mapping per El Capitan tenant |
| `status` | `active` or `disabled` |
| `configuration` | Endpoint, definition version IDs and content hashes, `concurrency_per_subscription`, optional suspension timeout. No secrets |
| `encrypted_credentials`, `encryption_key_id` | The API key and the whole broker URL, encrypted with `CREDENTIAL_ENCRYPTION_KEY` |
| `revision` | Increases by one with each change |

The encryption binds the credentials to the mapping ID, both tenant IDs, the product and the endpoint. Ciphertext copied to another row, or a row whose endpoint was edited, cannot be decrypted.

The two tenant IDs, the endpoint and an existing definition version cannot be changed. Remapping a tenant is not supported. The endpoint is resolved where the roles run, so host processes and containers [need different mappings](local_deployment.md#connect-el-capitan).

## Requirements

- Apply the migrations with `npm run db:migrate`. A database that already has mappings needs the [coordinated upgrade](#upgrade-to-per-subscription-capacity).
- Raise the [RabbitMQ acknowledgement timeout](#rabbitmq-acknowledgement-timeout) before any worker connects.
- Give the API, the coordinator, the worker and the command the same `CREDENTIAL_ENCRYPTION_KEY` and `CREDENTIAL_ENCRYPTION_KEY_ID`.
- `TENANT_MAPPING_REFRESH_MS` sets how often the coordinator and worker reread the mappings. The default is 5000 ms and the range is 100 to 60000 ms.

## Change a mapping over HTTP

An operator changes the mapping of a tenant with its AgenticVerse tenant ID. `admin` and `base` are defined in [tenant administration](tenant_administration.md#recover-from-a-lost-response).

```sh
mapping="$base/tenants/<tenant_id>/el-capitan-mapping"
admin "$mapping"
admin -X PATCH "$mapping" -d '{"concurrency_per_subscription":2,"expected_revision":"1"}'
admin -X POST "$mapping/disable"
admin -X POST "$mapping/enable"
admin -X POST "$mapping/rotate"
```

The verification and limits are the same as for the command.

### Rotate or refresh credentials

`rotate` reads the tenant's current broker credentials from El Capitan v0.7.0 or newer and stores them. Both fields of its body are optional:

| Field | Effect |
| --- | --- |
| `api_key` | Replaces the stored El Capitan key. It must belong to the mapped El Capitan tenant. Without it, the stored key is used and kept |
| `expected_revision` | Refuses the change with 409 if the mapping has another revision |

The key in use needs `can_read_broker_credentials`, and the stored endpoint must be in the API's `EL_CAPITAN_ALLOWED_ENDPOINTS`. Otherwise the request returns 400 before any key is sent. This also applies to mappings that were created with the command. The El Capitan tenant and the endpoint never change. If the credentials are the same as before, the revision stays and no worker restarts.

AgenticVerse never rotates anything in El Capitan and does not look for changes by itself. After an operator [rotates the broker credentials there](https://github.com/vsinghania/el-capitan/blob/v0.7.0/api/administration-v1.md#rotate-broker-credentials), call `rotate` without a body. The old broker user stops working at once, so do it right away.

To replace the API key, keep the secret out of the process list:

```sh
admin "$mapping/rotate" --data-binary @- < /secure/path/api_key.json # {"api_key":"..."}
```

For a broker user that El Capitan does not manage, or an older engine, use the [`rotate` command](#commands). It takes both credentials from you.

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
| `rotate` | `{"api_key": "...", "broker_url": "..."}` | Replaces both credentials with the supplied ones. It does not read them from El Capitan |
| `update` | `concurrency_per_subscription`, `session_definition` or both | Changes the slots of each definition, or adds the session definition if there is none |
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
  "concurrency_per_subscription": 1,
  "session_definition": {
    "definition_version_id": "<execute v2 version ID>",
    "content_hash": "<execute v2 content hash>"
  }
}
```

`concurrency_per_subscription` defaults to 1. The former `concurrency` field is rejected, because it counted differently. `session_definition` is needed only for [external session tasks](m4_sessions.md#provisioning-and-rollout) and also accepts `suspension_timeout_ms`. Remote endpoints require HTTPS and AMQPS. HTTP and AMQP work at loopback, and at `http://el-capitan:8080` and `el-capitan-rabbitmq:5672` if a [local Compose deployment](local_deployment.md#plain-http-and-amqp) opts in.

### What is verified

Before a change is stored, the command reads the execute definitions from El Capitan with the supplied API key and compares version, hash, schema and policy. `disable` skips this. Provisioning and `rotate` over HTTP also read the tenant and its broker credentials from the engine, which needs El Capitan v0.7.0.

Two things are not verified:

- **The El Capitan tenant ID in `create` and `import`.** Record the ID and the key together when you create them.
- **The broker password** that you supply to the command. A wrong one is stored, and the worker then logs connection warnings and receives no tasks. Check the worker after every new or rotated credential. If the user has the engine's own name format, `wfe-tenant-<tenant ID>.<suffix>`, its tenant ID must match.

### Limits

- 16 active mappings.
- `concurrency_per_subscription` from 1 to 8, and 32 [execution slots](#capacity) in total across the active mappings.
- 256 mappings in total, including disabled ones. Mappings are not deleted. New ones are refused beyond that.
- No two mappings share an API key, a broker user or a definition version. Disabled mappings count, because their tasks may still be running.

### Capacity

A worker subscribes to each execute definition of a mapping separately: v1 always, and v2 when `session_definition` is set. Each subscription has its own slots and never borrows from another one.

```text
slots of a mapping = concurrency_per_subscription x (session_definition ? 2 : 1)
total              = sum over the active mappings, at most 32
```

| Active mappings | Slots |
| --- | ---: |
| One without sessions at 4 | 4 |
| One with sessions at 4 | 8 |
| Two with sessions at 4 | 16 |
| Four with sessions at 4 | 32 |
| The same four, and one without sessions at 1 | 33, refused |
| Sixteen with sessions at 1 | 32 |

`create`, `import`, `enable`, `rotate` and `update` check the total of the whole set and change nothing if it is exceeded. Adding a session definition doubles the slots of a mapping, so it can be refused too. Mappings that a worker cannot use at the moment still count. Disabled mappings do not.

What the total is not:

- **Not a cluster-wide quota or a rate limit.** Every worker process runs every active mapping. Two replicas can run twice as many tasks.
- **Not a hard limit at every instant.** A retired worker keeps its slots while it drains. If you disable one mapping and enable another, both can run for a short time.
- **Not session admission.** A session still runs one turn at a time. Slots only let turns of different sessions run together.

When all slots of a subscription are in use, further tasks stay in RabbitMQ, where a replica with a free slot can take them.

## RabbitMQ acknowledgement timeout

A worker acknowledges a task's notification when the attempt ends. RabbitMQ closes the subscription of a worker that takes longer than its acknowledgement timeout, which is 30 minutes by default. The attempt goes on and the worker reconnects, but the tenant's intake is interrupted.

Set the timeout above twice the longest attempt the engine accepts, plus a margin. With El Capitan's default `MAX_ATTEMPT_TIMEOUT` of one hour, use three hours. A broker administrator applies it as a policy with El Capitan's [`worker-ack-timeout.sh`](https://github.com/vsinghania/el-capitan/blob/v0.5.0/scripts/worker-ack-timeout.sh), where `rabbitmqctl` is available:

```sh
sh worker-ack-timeout.sh / 10800000
```

**Apply it before the workers connect.** A connected worker keeps the old timeout until it reconnects, even though the queue already shows the new policy. AgenticVerse does not set or check this policy. See the [El Capitan operations guide](https://github.com/vsinghania/el-capitan/blob/v0.5.0/docs/operations.md#rabbitmq-acknowledgement-timeout).

If a worker loses its broker connection, running attempts continue under their engine lease. After it reconnects, it can briefly hold up to one more notification per slot. Those tasks are not claimed until a slot is free. Late or repeated notifications never start a second attempt, because the engine decides who owns a task.

## Add a tenant to running roles

The coordinator and worker can already be running, even with no mappings. [Provision the tenant over HTTP](tenant_administration.md#provision-a-tenant). Within the refresh interval the coordinator logs `Tenant mapping loaded` and each worker logs `Tenant worker started`, both with the `mapping_id` and `revision`.

The [quickstart](quickstart.md) shows this for one local tenant.

### Adopt or repair with the command

Use the commands below when HTTP provisioning does not fit: the engine is older than v0.7.0, the AgenticVerse tenant exists but was never connected, or existing definitions have to be adopted with their IDs. Runs that were already queued for the tenant are dispatched once it is mapped.

1. If there is no AgenticVerse tenant yet, create one and store its key safely.

   ```sh
   npm --silent run tenant:provision -- customer "Example"
   ```

2. Create the El Capitan tenant, its API key and its restricted RabbitMQ user with the [El Capitan administration guide](https://github.com/vsinghania/el-capitan/blob/v0.5.0/api/administration-v1.md).
3. Set `EL_CAPITAN_ENDPOINT` and `EL_CAPITAN_API_KEY` from your secret store and register the definitions. Keep both outputs.

   ```sh
   npm --silent run el-capitan:provision
   npm --silent run el-capitan:provision -- --sessions
   ```

4. Write the mapping to a file that only you can access, create it, then delete the file.

   ```sh
   npm --silent run tenant-mapping -- create --file /secure/path/mapping.json
   ```

## How changes take effect

Every process rereads the mappings on its own timer. A change is eventual, bounded by the refresh interval plus the drain. Nothing recalls work that is already running.

**Disable.** The coordinator checks the mapping in the database immediately before each submission and each session resume, so it starts nothing new once the change is committed. A request already on its way can still arrive. Workers stop taking tasks at their next refresh. Attempts already running may finish, and the coordinator keeps observing tasks it submitted. Queued runs stay `QUEUED` and suspended session turns stay suspended until the mapping is enabled.

A worker can still claim a task between the change and its next refresh. That task runs normally, and the worker then stops taking more. It is not refused, because El Capitan counts every returned task as a used attempt and offers no way to hand one back. Disabling a mapping therefore never fails a task, even with `max_attempts` of 1.

[Suspending the AgenticVerse tenant](tenant_administration.md#suspend-and-reactivate) is different. It closes the tenant's API and refuses new work, but accepted work keeps being dispatched and executed, and the mapping does not change.

**Rotate.** Each worker drains and then starts again with the new credentials. The coordinator switches at its next refresh. Keep the old API key valid until every worker has logged `Tenant worker started` with the new revision, then revoke it. The broker user is different if El Capitan manages it: its [rotation](https://github.com/vsinghania/el-capitan/blob/v0.7.0/api/administration-v1.md#rotate-broker-credentials) deletes the old user at once, so new tasks wait in the queue until you [refresh the mapping](#rotate-or-refresh-credentials) and the workers have the new URL. A submission with an unknown result is repeated with the new key and the same idempotency key, so it does not create a second run.

**Update.** Works like a rotation. A task assigned to the previous worker still runs.

After any of these changes, running attempts have up to five minutes to finish, which is the longest drain the El Capitan SDK allows. The tenant's next worker in that process starts only when they are done, so a long attempt delays new work for that tenant and no other. A draining worker takes no tasks, but RabbitMQ counts it as a consumer until its attempts end. An attempt that needs more than five minutes is aborted, which uses up one attempt. Wait for such runs to finish before you change their mapping.

Stopping the process is limited separately. Running attempts then have `SHUTDOWN_TIMEOUT_MS` minus one second.

## When something is unavailable

| Situation | Behavior |
| --- | --- |
| No mappings | Both roles stay up and idle. The coordinator warns `Pending runs have no El Capitan tenant mapping` |
| Missing or wrong encryption key, or an altered row | `Tenant mapping could not be read`. That tenant is skipped |
| Local Compose address without its opt-in | `Tenant mapping could not be read` with the reason `transport_not_allowed`. That tenant is skipped, and the mapping can only be disabled. Other mappings can still be changed |
| Rejected API key, wrong definition or unreachable engine | `Tenant worker was unavailable` or `Tenant mapping could not be verified`, with a reason. That tenant is retried with a delay that grows to 60 seconds |
| AgenticVerse database unavailable | Every worker stops taking tasks and drains. Work resumes after the next successful read |

One tenant's failure does not stop the others. An unexpected error, such as a programming defect, still stops the process with status 1.

An unreadable mapping can be repaired with `rotate` or taken out of use with `disable`. Until it is repaired, commands that change other mappings fail, because the uniqueness rules cannot be checked.

### Encryption key limits

There is one encryption key, shared with the provider and MCP credentials, and no command that re-encrypts stored values. **Back the key up. With two or more mappings, a lost or replaced key cannot be repaired with these commands.** Every mapping becomes unreadable at once, and `rotate` on one is refused because the others cannot be checked. Only restoring the original key makes them usable again. `disable` still works.

With a single mapping, `rotate` under the new key repairs it.

## Upgrade to per-subscription capacity

Migration `0013_subscription_concurrency` renames `concurrency` to `concurrency_per_subscription` in every stored mapping and keeps the number. It raises each converted revision by one. Identities, status, credentials, definitions, runs and sessions do not change.

**The same number now means more for a mapping with sessions.** It used to be shared by both definitions and now applies to each. A mapping with sessions at 4 could run 4 tasks per process and can now run 8. One without sessions is unaffected.

The previous release cannot read migrated mappings, and this release cannot read unmigrated ones. Do not run both against one database.

1. Raise the [acknowledgement timeout](#rabbitmq-acknowledgement-timeout) and check it on every ready queue. It is compatible with the previous release.
2. With the previous release still running, run the read-only preflight from the new release's directory.

   ```sh
   psql "$DATABASE_URL" -f scripts/subscription_concurrency_preflight.sql
   ```

   It lists each mapping ID with its slots now and after the upgrade. The `total active` line must say `ready`.
3. If it says `blocked`, decide per customer what to change, and do it with the **previous** release. Nothing is reduced or disabled for you.

   | Reason | Fix |
   | --- | --- |
   | More than 32 slots | Lower `concurrency` with `tenant-mapping update`, or disable mappings |
   | Malformed active mapping | `tenant-mapping disable <mapping_id>`. The migration leaves a malformed disabled mapping as it is, and `list` shows its configuration as `null` |

   Malformed includes an endpoint that this release cannot read, such as one with another scheme, credentials or a query. The check also refuses unusual spellings of a host, such as a shortened IP address or non-ASCII letters. The preflight names the mapping and never prints its endpoint.

   To keep the present total of a mapping with sessions, halve its number. At 1 it always becomes 2 slots, one for each definition.
4. Stop every coordinator, worker and API process and let the workers drain. Stop using the mapping commands.
5. Back up PostgreSQL.
6. Run `npm run db:migrate` with the new release. It repeats the preflight checks under the mapping lock and changes either every mapping or none.

   If it is refused, the command exits with status 1 and **does not print the reason**, because `drizzle-kit` hides database errors. Run the preflight again to see it. The PostgreSQL log has the full message.
7. Start the new release with the same encryption settings. Check `tenant-mapping list` and wait for `Tenant worker started` for each active mapping.

### Roll back

Restoring the backup would lose every run and session change made since. Rename the setting back instead:

1. Stop every process of the new release and stop using the mapping commands.
2. Run the rollback from the new release's directory.

   ```sh
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/subscription_concurrency_rollback.sql
   ```

   It keeps later settings, credentials and work, and raises each converted revision by one. It also removes the migration from Drizzle's ledger, so a later upgrade applies it again. It refuses to run if a newer migration was applied, which includes `0014_tenant_provisioning` of the current release.
3. Start the previous release. It reads the number as the total of a mapping again. The acknowledgement timeout can stay.

## Move from `EL_CAPITAN_TENANTS`

The coordinator, the worker and the API no longer start while `EL_CAPITAN_TENANTS` is set. The error names the setting and not its value.

1. Back up PostgreSQL. Get the current value from the worker's secret configuration. The coordinator's copy may have no `broker_url`, which is now required.
2. Raise the [acknowledgement timeout](#rabbitmq-acknowledgement-timeout) and apply the migrations. The previous release ignores the new table and can keep running.
3. Import the value with the new release. The command ignores the variable in its own environment, so it can still be set.

   The old value uses `concurrency`, which the import rejects. The `jq` step renames it and keeps the number. That number now applies to each definition, so check the new [total](#capacity) and lower it first if needed.

   ```sh
   printf '%s' "$EL_CAPITAN_TENANTS" |
     jq -c 'map(if has("concurrency") then .concurrency_per_subscription = .concurrency | del(.concurrency) else . end)' |
     npm --silent run tenant-mapping -- import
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
