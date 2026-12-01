#!/bin/sh
node /app/opencode-bridge/bridge.js &
exec "$@"
