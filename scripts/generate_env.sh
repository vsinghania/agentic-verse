#!/bin/sh
# Writes .env.example to the given file with a random encryption key. Refuses to touch an existing file.
set -eu

target=${1:?Usage: generate_env.sh <file>}
template=$(dirname "$0")/../.env.example

if [ -e "$target" ]; then
  echo "$target already exists and was not changed"
  exit 0
fi

umask 077
# 32 random bytes as base64url without padding.
encryption_key=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
set -C # Fails instead of overwriting a file that another run just created.
sed "s/replace-with-an-encryption-key/$encryption_key/" "$template" >"$target"
echo "Created $target with a random encryption key. Back it up: stored credentials cannot be read without it"
