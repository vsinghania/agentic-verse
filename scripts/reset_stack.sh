#!/bin/sh
# Deletes the containers and volumes of this Compose project after an explicit confirmation.
set -eu

confirmation=${1:-}
project=$(docker compose config | sed -n 's/^name: //p')
if [ -z "$project" ]; then
  echo 'Could not read the Compose project name' >&2
  exit 1
fi

if [ -z "$confirmation" ]; then
  if [ ! -t 0 ]; then
    echo "Nothing was deleted. Without a terminal, run: make reset CONFIRM=$project" >&2
    exit 1
  fi
  printf 'This permanently deletes every tenant, key, agent and run in "%s".\nType the project name to continue: ' "$project"
  read -r confirmation || true
fi

if [ "$confirmation" != "$project" ]; then
  echo 'Nothing was deleted' >&2
  exit 1
fi
docker compose down --volumes --remove-orphans
