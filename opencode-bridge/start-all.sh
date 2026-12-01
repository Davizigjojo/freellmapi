#!/bin/sh
set -e
node /app/opencode-bridge/bridge.js &
exec /usr/local/bin/docker-entrypoint.sh "$@"
