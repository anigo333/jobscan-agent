#!/bin/sh
set -eu
if [ ! -f "$JOBSCAN_HOME/config.yaml" ]; then
  node /app/dist/cli.js --home "$JOBSCAN_HOME" setup --non-interactive
fi
# Public binds require an explicit token; fail closed instead of printing an ephemeral secret.
: "${JOBSCAN_AUTH_TOKEN:?set JOBSCAN_AUTH_TOKEN in .env before starting Compose}"
exec node /app/dist/cli.js --home "$JOBSCAN_HOME" "$@"
