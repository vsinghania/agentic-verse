# Tenant administration

Operators manage the deployment through `/v1/admin`: they provision and suspend customer tenants, issue tenant keys, manage each tenant's [El Capitan mapping](tenant_mappings.md) and approve [MCP origins](m1_control_plane.md#approved-mcp-origins).

There are two kinds of keys, and neither works in place of the other.

| Key | Prefix | Works for |
| --- | --- | --- |
| Operator key | `avo_` | `/v1/admin` only. It belongs to no tenant and cannot use tenant routes |
| Tenant key | `avk_` | Every other `/v1` route, within its own tenant. It gets HTTP 401 from `/v1/admin` |

The [platform tenant](m1_control_plane.md#platform-tenant) is not an operator. It owns the shared agents, and its key is an ordinary tenant key.

## Operator keys

An operator key has full authority over the deployment, so there is no HTTP route that creates one. The command needs `DATABASE_URL`. With the containers, [run it in `tools`](local_deployment.md#operator-commands):

```sh
npm --silent run operator-key -- create --label 'Onboarding service'
npm --silent run operator-key -- create --label 'Contractor' --expires-at 2027-03-01T00:00:00Z
npm --silent run operator-key -- list
npm --silent run operator-key -- revoke <key_id>
```

`create` prints one JSON line with the `api_key`, which is stored only as a hash and cannot be shown again. Send it straight to your secret store. `list` returns up to 100 keys. Pass `next_cursor` as `--after` for more.

To rotate a key, create a replacement, switch the caller to it, then revoke the old key. A revoked or expired key stops working with the next request, on every replica. If every operator key is lost, create another with the command.

## Provision a tenant

One request creates the AgenticVerse tenant, its first API key, both execute definitions in El Capitan and the encrypted mapping.

### Before the first request

1. The El Capitan engine must be v0.7.0 or newer. Older engines cannot report the broker credentials of a tenant, and the request returns 503. An existing engine needs its [upgrade to schema 17](https://github.com/vsinghania/el-capitan/blob/v0.7.0/docs/configuration.md#upgrade-to-schema-17).
2. Give the API process these settings:

   | Setting | Value |
   | --- | --- |
   | `CREDENTIAL_ENCRYPTION_KEY`, `CREDENTIAL_ENCRYPTION_KEY_ID` | The same values as the coordinator and worker |
   | `EL_CAPITAN_ALLOWED_ENDPOINTS` | Up to 16 El Capitan base URLs, separated by commas. Provisioning and [`rotate`](tenant_mappings.md#rotate-or-refresh-credentials) over HTTP send an El Capitan key only to one of these, and return 503 while it is empty |
   | `EL_CAPITAN_ENDPOINT` | Optional. The [default endpoint](#default-endpoint) for provisioning, which must also be in the list |

3. Create the El Capitan tenant with its [administration API](https://github.com/vsinghania/el-capitan/blob/v0.7.0/api/administration-v1.md#provision-a-tenant) and set `initial_api_key_can_read_broker_credentials` to `true`. You need only `api_key.key` from the response. AgenticVerse never needs El Capitan operator or broker administrator credentials.

   For a tenant that exists already, issue another key with `can_read_broker_credentials`. The right cannot be added to an existing key. If El Capitan never stored the tenant's broker password, an operator must also [rotate its broker credentials](https://github.com/vsinghania/el-capitan/blob/v0.7.0/api/administration-v1.md#rotate-broker-credentials) there once.

### Request

```http
POST /v1/admin/tenants
Authorization: Bearer avo_...
Idempotency-Key: onboard-acme
Content-Type: application/json
```

```json
{
  "name": "Acme",
  "el_capitan": {
    "api_key": "<El Capitan api_key.key>"
  }
}
```

| Field | Rule |
| --- | --- |
| `Idempotency-Key` | Required, 1 to 128 visible ASCII characters. Choose it once per tenant and store it before you send the request |
| `name` | 1 to 120 characters. Names can repeat |
| `initial_api_key.label` | Optional. The default is `Initial key` |
| `el_capitan.endpoint` | Optional. The default is `EL_CAPITAN_ENDPOINT`. Without either, the request returns 400 |
| `el_capitan.api_key` | A key of the El Capitan tenant with `can_read_broker_credentials` |
| `el_capitan.concurrency_per_subscription` | Optional, 1 to 8. The default is 1. Both definitions are registered, so the tenant uses twice this number of [slots](tenant_mappings.md#capacity) |

The API asks El Capitan which tenant owns the key, then reads that tenant's current broker URL with the same key. The mapping stores both. `tenant_id` and `broker_url` are not accepted, so **check `target_tenant_id` in the response**: a valid key of the wrong El Capitan tenant connects that tenant.

The broker address comes from `WORKER_BROKER_URL` in El Capitan and must be reachable from the AgenticVerse workers. It must use AMQPS, except at loopback or in a [local Compose deployment](local_deployment.md#plain-http-and-amqp).

### Default endpoint

`EL_CAPITAN_ENDPOINT` serves requests that name no endpoint. A deployment with several engines sends `el_capitan.endpoint` for the others. Wherever the endpoint comes from, it must be in `EL_CAPITAN_ALLOWED_ENDPOINTS` and use HTTPS, except at loopback or in a [local Compose deployment](local_deployment.md#plain-http-and-amqp).

The mapping stores the endpoint that was used, so a new default applies to new tenants only. The `Idempotency-Key` covers that endpoint too:

- Naming the default, written as in `EL_CAPITAN_ENDPOINT`, and leaving it out are the same request.
- If the default changes before you repeat a request without an endpoint, the repeat returns 409, or 400 if the default was removed. Name the original endpoint to continue.

### Response

HTTP 201, with the tenant's key shown once:

```json
{
  "tenant": {
    "id": "<AgenticVerse tenant UUID>",
    "name": "Acme",
    "kind": "customer",
    "status": "active",
    "created_at": "2026-12-29T12:10:56.731Z",
    "updated_at": "2026-12-29T12:10:57.102Z"
  },
  "api_key": {"id": "<key UUID>", "key": "avk_..."},
  "tenant_mapping": {
    "id": "<mapping UUID>",
    "target_product": "el_capitan",
    "target_tenant_id": "<El Capitan tenant.id>",
    "status": "active",
    "revision": "1"
  }
}
```

Running coordinators and workers pick the tenant up within `TENANT_MAPPING_REFRESH_MS`. Wait for `Tenant worker started` with the mapping ID. The request does **not connect to the broker**. If the address is not reachable, the worker logs connection warnings and receives no tasks.

### Errors and retries

After a timeout, a lost response or a 5xx, repeat the **same request with the same `Idempotency-Key`**. It continues where it stopped, and requests sent at the same time still create one tenant.

| Status | Meaning | What to do |
| --- | --- | --- |
| 200 | The tenant was already complete. `api_key.key` is absent | If you never received the key, [replace it](#recover-from-a-lost-response) |
| 400 | Invalid field, no endpoint, or endpoint not allowed. Nothing was created | Correct the request, or `EL_CAPITAN_ENDPOINT` if the request names no endpoint |
| 409 | The `Idempotency-Key` belongs to a different request, or the deployment's encryption key or [default endpoint](#default-endpoint) has changed since | Send the original request, or use a new key for a new tenant |
| 409 | El Capitan rejected the API key, or the key cannot read broker credentials | Issue a key with `can_read_broker_credentials` and send it with a **new** `Idempotency-Key` |
| 409 | The El Capitan tenant, API key or broker user is already mapped, or there are not enough [slots](tenant_mappings.md#limits) | Free the resource and repeat, or correct the values and use a new key |
| 503 | El Capitan is unreachable or older than v0.7.0, its tenant is suspended, or a required setting is missing | Fix the cause and repeat |
| 503 | El Capitan has no usable broker credentials: it never stored them, a rotation is unfinished, it does not manage the broker, or it returned an address that this deployment refuses | Follow the error message in El Capitan, then repeat |

Every repeat reads the broker credentials again, so a rotation in El Capitan between two attempts does no harm. Correcting the API key changes the request, so it needs a new `Idempotency-Key`. The first attempt then stays in the tenant list as `provisioning`. It has no key and no mapping, uses no slots and can be ignored. There is no route that deletes it.

Error messages never contain the supplied values. The request itself is not stored, only a keyed hash that recognizes a repeat.

### Recover from a lost response

If the first response was lost, the repeat returns 200 with `api_key.id` but not the key. Issue a new key, then revoke the lost one:

```sh
admin "$base/tenants/<tenant_id>/api-keys" -d '{"label":"Backend"}'
admin -X POST "$base/tenants/<tenant_id>/api-keys/<lost_key_id>/revoke"
```

`admin` passes the operator key to curl over standard input, so that it is not visible in the process list:

```sh
base=http://127.0.0.1:3000/v1/admin
admin() {
  printf 'header = "Authorization: Bearer %s"\n' "$OPERATOR_API_KEY" |
    curl -fsS --config - -H 'Content-Type: application/json' "$@"
}
```

## Suspend and reactivate

```sh
admin -X PATCH "$base/tenants/<tenant_id>" -d '{"status":"suspended"}'
admin -X PATCH "$base/tenants/<tenant_id>" -d '{"status":"active"}'
```

A tenant is `provisioning`, `active` or `suspended`. Repeating a status changes nothing. The platform tenant cannot be suspended, because every tenant uses its registry.

| While suspended | Behavior |
| --- | --- |
| Tenant API | Every route returns 403 `tenant_suspended`, reads included. An event stream that is already open can last up to its 60-second limit |
| Accepted runs and session turns | Settle normally: they are dispatched, executed, retried and reconciled |
| New El Capitan tasks | Fail permanently and are not retried. The worker logs `"reason":"tenant_suspended"`. El Capitan records only the permanent failure |
| Mapping and workers | Unchanged. The mapping keeps its slots |
| Tenant keys | Stay valid for later. Operators can still issue and revoke them |

The status is checked again inside the transaction that accepts work, so nothing new is accepted once the PATCH has returned. Reactivating needs no provisioning.

### Stop a customer in both products

Suspension does not reach El Capitan. Workflows and callers there can keep submitting tasks for the tenant, and each new one fails as described above. **The order matters**, and neither product can tell you that all work across both has finished.

1. Suspend the AgenticVerse tenant.
2. Wait until its accepted runs have settled. The tenant's own API is closed, so ask the database:

   ```sql
   SELECT id, status, session_id FROM runs
   WHERE tenant_id = '<tenant_id>' AND status NOT IN ('SUCCEEDED', 'FAILED');
   ```

   Turns waiting in a paused session never settle, because resuming the session needs the tenant's API.
3. Suspend the tenant in El Capitan.

El Capitan refuses the tenant's API key while the tenant is suspended there, and AgenticVerse needs that key to finish work. If you suspend there first:

- Runs that were not submitted yet wait, and so do session turns that need a resume.
- Tasks that a workflow or another caller created in El Capitan cannot be confirmed. Each delivery uses up an attempt, so they can fail for good.
- Running workers continue, but a worker that restarts stays unavailable until the tenant is active again. So does a rotated or enabled mapping.

If a customer's access must end at once, suspend the AgenticVerse tenant and [disable its mapping](tenant_mappings.md#how-changes-take-effect). Attempts that are already running may still finish, and the other runs wait until the mapping is enabled again.

## Routes

All paths are below `/v1/admin`. Lists take `limit` (default 25, maximum 100) and `after`, and return `items` and `next_cursor`. Responses carry `Cache-Control: no-store`.

| Route | Purpose |
| --- | --- |
| `POST /tenants` | [Provision a tenant](#provision-a-tenant) |
| `GET /tenants`, `GET /tenants/:id` | Tenants with status and mapping summary |
| `PATCH /tenants/:id` | Change `name`, `status` or both |
| `POST /tenants/:id/api-keys` | Issue a key from `label` and an optional `expires_at`. Returned once |
| `GET /tenants/:id/api-keys` | Key metadata |
| `POST /tenants/:id/api-keys/:key_id/revoke` | Revoke a key |
| `GET /tenants/:id/el-capitan-mapping` | The mapping without credentials |
| `PATCH /tenants/:id/el-capitan-mapping` | Change `concurrency_per_subscription` |
| `POST /tenants/:id/el-capitan-mapping/rotate` | [Read the current broker credentials](tenant_mappings.md#rotate-or-refresh-credentials) and optionally replace `api_key` |
| `POST /tenants/:id/el-capitan-mapping/enable`, `.../disable` | Resume or stop new work |
| `POST /mcp-egress-origins`, `GET /mcp-egress-origins`, `PATCH /mcp-egress-origins/:id` | [MCP origins](m1_control_plane.md#approved-mcp-origins) |

Every mapping change accepts an optional `expected_revision`, the `revision` string you last read. The change returns 409 if the mapping has moved on. See [how mapping changes take effect](tenant_mappings.md#how-changes-take-effect).

Tenants can also manage their own keys through `/v1/api-keys`. Those routes act only on the calling tenant and stop working while it is suspended.

## Upgrade

### Credential discovery

Provisioning and rotation no longer accept `el_capitan.tenant_id` or `broker_url`, and return 400 if a request contains them. There is no migration. Stored mappings, their workers and the [`tenant-mapping` command](tenant_mappings.md#commands) are unchanged.

1. Upgrade El Capitan to v0.7.0. The previous AgenticVerse release works with it. With an older engine, the new release returns 503 for provisioning and `rotate` over HTTP, and running tenants are not affected.
2. Finish incomplete provisioning requests with the previous release. A request in the old form cannot be resumed, because the two releases describe it differently. Otherwise provision the tenant again with a new `Idempotency-Key` and ignore the one that stays `provisioning`.
3. Upgrade AgenticVerse and remove the two fields from callers. Completed tenants are safe: repeating their old request returns 400, and sending it in the new form with the old `Idempotency-Key` returns 409.
4. Before you first use `rotate` for an existing tenant, issue an El Capitan key with `can_read_broker_credentials` and send it as `api_key`. The stored key does not have the right.

### Tenant provisioning

Migration `0014_tenant_provisioning` adds the `operator_api_keys` and `tenant_provisionings` tables and the new tenant statuses. IDs, keys, mappings, runs and sessions are unchanged.

**Tenants that were `disabled` become `suspended`, which means something slightly different.** Both lock the tenant out. The previous release also failed a disabled tenant's work when a worker had already claimed it. Now, work that was accepted earlier settles. To keep a disabled tenant's earlier work from running, also disable its mapping before you start the new workers.

1. Back up PostgreSQL. Stop every API, coordinator and worker.
2. Run `npm run db:migrate` with the new release.
3. Set `EL_CAPITAN_ALLOWED_ENDPOINTS` for the API and create the first operator key.
4. Change callers of `/v1/mcp-egress-origins` to `/v1/admin/mcp-egress-origins` with an operator key. The old route returns 404, and the platform tenant's key no longer manages origins.
5. Start the new release. The engine upgrade to v0.5.0 can come before or after. Until then only provisioning over HTTP is unavailable.

To roll back, stop every process and start the previous release on the migrated database. It treats `provisioning` and `suspended` tenants as inactive, so it can fail claimed work of a suspended tenant. It cannot set the `disabled` status any more. Operator keys do nothing there, and MCP origins need the platform tenant's key again. Do not suspend tenants while workers of the previous release are running.
