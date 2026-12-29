#!/bin/sh
# The coordinator and the worker serve no health endpoint, so Compose counts them as started even if they exit at once
# and Docker keeps restarting them. This checks that each one runs through a short period without a restart.
set -eu

STABLE_SECONDS=5
ROLES='agentic-verse-coordinator agentic-verse-worker'

# Every restart changes the start time.
read_state() {
  docker inspect --format '{{.State.Status}} {{.State.StartedAt}}' "$(docker compose ps --all --quiet "$1")"
}

read_states() {
  for role in $ROLES; do
    echo "$role $(read_state "$role")"
  done
}

earlier=$(read_states)
sleep "$STABLE_SECONDS"
later=$(read_states)

failed=0
for role in $ROLES; do
  state=$(echo "$later" | grep "^$role ")
  case $state in
    "$role running "*)
      if [ "$state" = "$(echo "$earlier" | grep "^$role ")" ]; then
        continue
      fi
      ;;
  esac
  failed=1
  echo "$role did not keep running. The end of its log:" >&2
  docker compose logs --no-log-prefix --tail 10 "$role" >&2
done
exit "$failed"
