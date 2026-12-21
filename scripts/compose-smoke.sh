#!/usr/bin/env bash
set -euo pipefail
export JOBSCAN_AUTH_TOKEN=${JOBSCAN_AUTH_TOKEN:-compose-smoke-synthetic-token-00000000}
cleanup() { docker compose down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM
cleanup

docker compose config --quiet
docker compose build
docker compose up -d
wait_healthy() {
  local state=""
  for _ in $(seq 1 90); do
    state=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$(docker compose ps -q jobscan)")
    [[ "$state" == healthy ]] && return 0
    [[ "$state" == unhealthy ]] && { docker compose logs; return 1; }
    sleep 1
  done
  docker compose logs
  return 1
}
wait_healthy

uid=$(docker compose exec -T jobscan id -u)
[[ "$uid" == 10001 ]]
docker compose exec -T jobscan node /app/dist/cli.js --home /data start --check | grep '"ready": true' >/dev/null
docker compose exec -T jobscan node /app/dist/cli.js --home /data browser doctor > /tmp/jobscan-compose-browser-doctor.json
grep '"ready": true' /tmp/jobscan-compose-browser-doctor.json >/dev/null
grep '"available": true' /tmp/jobscan-compose-browser-doctor.json >/dev/null
# Independent readiness labels: model remains honestly unconfigured, adapters retain measured tiers.
docker compose exec -T jobscan node /app/dist/cli.js --home /data doctor > /tmp/jobscan-compose-doctor.json 2>&1 || true
grep 'model provider is not configured' /tmp/jobscan-compose-doctor.json >/dev/null

docker compose exec -T jobscan sh -c "printf '%s\\n' 'synthetic fixture home only' > /data/.standalone-fixture-smoke && chmod 600 /data/.standalone-fixture-smoke"
docker compose exec -T jobscan node --input-type=module -e "import { runStandaloneFixtureSmoke } from '/app/dist/release/standalone-fixture-smoke.js'; console.log(JSON.stringify(await runStandaloneFixtureSmoke('/data', '/app/fixtures/standalone')))" > /tmp/jobscan-compose-standalone-fixture-smoke.json
node - /tmp/jobscan-compose-standalone-fixture-smoke.json <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (report.adapters.length !== 7 || !report.adapters.every((item) => item.sharedEngine && item.tier !== 'production-ready')) throw new Error('adapter readiness/shared-engine diagnostics failed');
if (!report.greenhouse.receiptValidated || !report.permissions.private) throw new Error('receipt/private-permission smoke failed');
for (const key of ['jobs','applications','receipts']) if (report.restart[`${key}Before`] !== report.restart[`${key}After`]) throw new Error(`initial dedupe failed: ${key}`);
NODE

before=$(docker compose exec -T jobscan node /app/dist/cli.js --home /data status)
docker compose restart jobscan >/dev/null
wait_healthy
after=$(docker compose exec -T jobscan node /app/dist/cli.js --home /data status)
node - "$before" "$after" <<'NODE'
const before = JSON.parse(process.argv[2]);
const after = JSON.parse(process.argv[3]);
if (before.jobs !== after.jobs) throw new Error('jobs did not persist across restart');
if (JSON.stringify(before.applications) !== JSON.stringify(after.applications)) throw new Error('application state changed across restart');
NODE
# An identical fixture run must not add jobs, applications, or a duplicate submission receipt.
docker compose exec -T jobscan node --input-type=module -e "import { runStandaloneFixtureSmoke } from '/app/dist/release/standalone-fixture-smoke.js'; console.log(JSON.stringify(await runStandaloneFixtureSmoke('/data', '/app/fixtures/standalone')))" > /tmp/jobscan-compose-rerun.json
node - /tmp/jobscan-compose-rerun.json <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (report.restart.jobsAfter !== 7 || report.restart.applicationsAfter !== 7 || report.restart.receiptsAfter !== 7) throw new Error('restart rerun produced duplicate durable state');
NODE
docker compose exec -T jobscan grep -Eq '^  enabled: false$' /data/config.yaml

echo "compose smoke passed: non-root sandboxed runtimes, independent diagnostics, shared-engine E2E, persistence, and zero duplicate submission"
