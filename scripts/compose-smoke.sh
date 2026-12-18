#!/usr/bin/env bash
set -euo pipefail
export JOBSCAN_AUTH_TOKEN=${JOBSCAN_AUTH_TOKEN:-compose-smoke-synthetic-token-00000000}
cleanup() { docker compose down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker compose up --build -d
for _ in $(seq 1 60); do
  state=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$(docker compose ps -q jobscan)")
  [ "$state" = healthy ] && break
  [ "$state" = unhealthy ] && { docker compose logs; exit 1; }
  sleep 1
done
[ "${state:-}" = healthy ] || { docker compose logs; exit 1; }
docker compose exec -T jobscan node /app/dist/cli.js --home /data status | grep '"jobs": 0' >/dev/null
docker compose exec -T jobscan node /app/dist/cli.js --home /data browser doctor | grep '"ready": true' >/dev/null
docker compose exec -T jobscan node /app/dist/cli.js --home /data browser doctor | grep '"available": true' >/dev/null
docker compose restart jobscan >/dev/null
for _ in $(seq 1 30); do
  state=$(docker inspect --format '{{.State.Health.Status}}' "$(docker compose ps -q jobscan)")
  [ "$state" = healthy ] && break
  sleep 1
done
docker compose exec -T jobscan grep -Eq '^  enabled: false$' /data/config.yaml
echo "compose smoke passed"
