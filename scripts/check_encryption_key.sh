#!/bin/sh
# Stops `make up` when the stack has no encryption key. It never creates one, because the database may already hold
# credentials that were encrypted with a key from somewhere else.
set -eu

configuration=$(docker compose config --format json)
case $configuration in
  *'"CREDENTIAL_ENCRYPTION_KEY": ""'*)
    echo 'Set CREDENTIAL_ENCRYPTION_KEY in .env. See docs/local_deployment.md#the-encryption-key' >&2
    exit 1
    ;;
esac
