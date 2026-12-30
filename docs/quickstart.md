# Quickstart: standalone run and session

This guide runs the API, coordinator and worker as host processes on a local
workstation. [Local deployment](local_deployment.md) runs them in containers.
Use a fresh development database and non-production credentials. The
control plane alone needs no model credentials; the execution examples call
OpenAI and can incur provider charges. Never copy production keys into
examples or issue reports.

## 1. Start AgenticVerse's database

Use Node.js 22.24.0, npm 10+, Docker with Compose v2, curl and jq. In Bash,
from a checkout of AgenticVerse:

```sh
make env infra-up # Keeps an existing .env.
npm ci
npm run db:migrate
npm run build
```

El Capitan credentials are stored encrypted with the key that `make env` wrote to
`.env`. Back it up, because they cannot be read without it. If your `.env` is
older and has no key, generate one for this shell and keep it:

```sh
export CREDENTIAL_ENCRYPTION_KEY="$(node -p \
  'require("node:crypto").randomBytes(32).toString("base64url")')"
```

## 2. Create an El Capitan tenant

AgenticVerse works with the independently deployed El Capitan engine. This guide
needs [v0.5.0](https://github.com/vsinghania/el-capitan/tree/v0.5.0) or newer,
which creates a tenant with its API key and RabbitMQ user in one request. The El
Capitan TypeScript SDK 0.7.0 is already in our lockfile.

Use a running compatible engine, or start a development engine from a checkout of
current El Capitan main. Its
[Compose setup](https://github.com/vsinghania/el-capitan/blob/main/docs/configuration.md#run-the-server-in-docker-compose)
starts PostgreSQL and RabbitMQ and sets the
[acknowledgement timeout](tenant_mappings.md#rabbitmq-acknowledgement-timeout)
that long runs need. In the El Capitan checkout:

```sh
make env
docker compose -f compose.yaml -f compose.host.yaml up -d --build --wait
```

Still in the El Capitan checkout, create an El Capitan operator key and use it to
create a tenant. The response shows the tenant's credentials once:

```sh
export EL_CAPITAN_ENDPOINT=http://127.0.0.1:8080 # Adjust it to your engine's port.
ec_operator_key="$(docker compose exec -T el-capitan \
  el-capitan operator-key create --name quickstart | jq -er .api_key)"

ec_tenant="$(printf 'header = "Authorization: Bearer %s"\n' "$ec_operator_key" |
  curl -fsS --config - -H 'Content-Type: application/json' \
    -H 'Idempotency-Key: agenticverse-quickstart' \
    -d '{"name":"agenticverse-quickstart"}' "$EL_CAPITAN_ENDPOINT/v1/admin/tenants")"
unset ec_operator_key
```

For the El Capitan v0.6.0 tag, use the service name `workflow-engine`
instead of `el-capitan` in the `docker compose exec` command. The executable is
still `el-capitan`. If using v0.5.0, both the service and executable retain the
old name; use that release's linked setup guide for host development.

Return to the AgenticVerse checkout in the same shell. AgenticVerse never needs
the El Capitan operator key.

## 3. Start the API and provision the tenant

The API sends credentials only to El Capitan endpoints that the deployment
allows:

```sh
export EL_CAPITAN_ALLOWED_ENDPOINTS="$EL_CAPITAN_ENDPOINT"
node --enable-source-maps dist/web-server/server.js &
api_pid=$!
curl -fsS --retry 10 --retry-connrefused http://127.0.0.1:3000/readyz
```

Create an AgenticVerse operator key, then provision the customer tenant. One
request creates the tenant and its first key, registers the execute definitions
in El Capitan and stores the encrypted mapping. `call` passes a key and the body
to curl without putting either in the process list:

```sh
base=http://127.0.0.1:3000
OPERATOR_API_KEY="$(npm --silent run operator-key -- create --label Quickstart | jq -er .api_key)"

# Usage: call <key> <curl arguments>
call() {
  local key="$1"; shift
  curl -fsS --config <(printf 'header = "Authorization: Bearer %s"\n' "$key") "$@"
}

tenant_json="$(jq -c --arg endpoint "$EL_CAPITAN_ENDPOINT" '{
    name: "Quickstart",
    el_capitan: {
      tenant_id: .tenant.id,
      endpoint: $endpoint,
      api_key: .api_key.key,
      broker_url: .broker_credentials.url
    }
  }' <<< "$ec_tenant" |
  call "$OPERATOR_API_KEY" -H 'Content-Type: application/json' \
    -H 'Idempotency-Key: quickstart' --data-binary @- "$base/v1/admin/tenants")"
AGENTICVERSE_API_KEY="$(jq -er .api_key.key <<< "$tenant_json")"
jq 'del(.api_key.key)' <<< "$tenant_json"
unset tenant_json
```

If the request fails, run the block again from `tenant_json=`. The same
`Idempotency-Key` continues the same tenant. Once it has succeeded, run
`unset ec_tenant`. [Tenant administration](tenant_administration.md) explains
the errors, operator keys and suspension.

## 4. Start the execution roles

Supply a valid OpenAI key only to the process that needs it. For this
single-shell local example, start the coordinator before injecting the model key
and launching the worker:

```sh
node --enable-source-maps dist/coordinator/main.js &
coordinator_pid=$!

read -r -s -p 'OpenAI API key: ' OPENAI_API_KEY; printf '\n'
export OPENAI_API_KEY
node --enable-source-maps dist/worker/main.js &
worker_pid=$!
unset OPENAI_API_KEY
```

Wait for `Tenant mapping loaded` from the coordinator and `Tenant worker
started` from the worker. A `Tenant worker was unavailable` warning names the
reason and is retried. API readiness checks database reachability. It does
not prove that a worker is available.

```sh
api() {
  call "$AGENTICVERSE_API_KEY" "$@"
}
request_key() {
  node -e 'process.stdout.write(require("node:crypto").randomUUID())'
}
api "$base/v1/api-keys?limit=1" | jq .
```

## 5. Execute a standalone run

Choose an OpenAI model your key can access (the example uses
`gpt-4.1-mini`). The agent uses no MCP tools and has bounded execution
limits. To use MCP tools, first
[approve the server's origin](m1_control_plane.md#approved-mcp-origins).
The request is asynchronous.

```sh
agent='{
  "kind": "inline",
  "config": {
    "runtime": {"kind": "openai_agents", "model": "gpt-4.1-mini"},
    "instructions": "Answer the user concisely.",
    "limits": {"max_attempts": 1, "max_model_invocations": 2, "run_timeout_ms": 60000},
    "tools": [],
    "instruction_policy_ids": [],
    "edges": []
  }
}'

key="$(request_key)"
run_body="$(jq -cn --argjson agent "$agent" '{agent: $agent, input: "Give a one-sentence greeting."}')"
run_id="$(api -H "Idempotency-Key: $key" -H 'Content-Type: application/json' \
  --data-binary "$run_body" "$base/v1/runs" | jq -er .id)"
api "$base/v1/runs/$run_id" | jq '{id, status, output, error}'
```

Repeat the last GET until the status is `SUCCEEDED` or `FAILED`; do not
submit a new run just to poll its state. Replaying the identical POST with
the same key returns the original run. To observe committed events and model
invocations:

```sh
api -N "$base/v1/runs/$run_id/events"
api "$base/v1/runs/$run_id/model-invocations" | jq .
```

SSE streams committed events and can reconnect using `Last-Event-ID`.
Disconnecting the stream does not cancel the run.

## 6. Execute two turns in one session

Create a session using the same inline agent. Session creation pins the
graph and does not execute a model call:

```sh
session_id="$(api -H 'Content-Type: application/json' \
  --data-binary "$(jq -cn --argjson agent "$agent" '{agent: $agent}')" \
  "$base/v1/sessions" | jq -er .id)"

turn() {
  api -H "Idempotency-Key: $(request_key)" -H 'Content-Type: application/json' \
    --data-binary "$(jq -cn --arg session_id "$session_id" --arg input "$1" \
      '{session_id: $session_id, input: $input}')" "$base/v1/runs" | jq -er .id
}

first="$(turn 'Remember that the project codename is Maple.')"
api "$base/v1/runs/$first" | jq '{status, output, error}'
```

After the first run succeeds, submit the next turn and inspect it:

```sh
second="$(turn 'What is the project codename?')"
api "$base/v1/runs/$second" | jq '{status, output, error}'
api "$base/v1/sessions/$session_id/runs" | jq .
```

Poll the second run until terminal. Successful earlier turns contribute to
conversation continuity; turns are admitted FIFO, with one active run per
session. A terminal failure of the active run pauses the session. Inspect the
failure and explicitly resume before sending more turns. Resume does not retry
the failed turn. See the [session guide](m4_sessions.md).

## 7. Stop the local roles

When both runs have completed, stop the three processes started above:

```sh
kill -TERM "$worker_pid" "$coordinator_pid" "$api_pid"
wait "$worker_pid" "$coordinator_pid" "$api_pid"
unset AGENTICVERSE_API_KEY OPERATOR_API_KEY
docker compose stop
```

Stop the independent El Capitan stack separately, following its operations
guide. Retain volumes. Revoke disposable tenant credentials when no longer
needed. The local setup is for development, not a production deployment.
