#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
tmp=$(mktemp -d)
pkg=""
cleanup() {
  [[ -z "$pkg" ]] || rm -f "$root/$pkg"
  rm -rf "$tmp"
}
trap cleanup EXIT INT TERM
pkg=$(npm pack --silent)
prefix="$tmp/prefix"
home="$tmp/home"
mkdir -m 700 "$prefix"
npm install --ignore-scripts --prefix "$prefix" "$root/$pkg" >/dev/null
installed="$prefix/node_modules/jobscan-agent"
cli="$installed/dist/cli.js"
fixtures="$installed/fixtures/standalone"
[[ -f "$cli" && -d "$fixtures" ]]
[[ -x "$installed/scripts/package-canary.sh" ]]

mkdir -m 700 "$tmp/no-hermes-bin"
for cmd in node npm grep rm mkdir chmod python3 env; do
  command -v "$cmd" >/dev/null && ln -s "$(command -v "$cmd")" "$tmp/no-hermes-bin/$cmd"
done
[[ ! -e "$tmp/no-hermes-bin/hermes" ]]
export PATH="$tmp/no-hermes-bin"
unset HERMES_HOME HERMES_PROFILE HERMES_SESSION_ID HERMES_KANBAN_TASK HERMES_KANBAN_WORKSPACE || true
export JOBSCAN_HOME="$home"
mkdir -m 700 "$home"
printf '%s\n' 'synthetic fixture home only' > "$home/.standalone-fixture-smoke"
chmod 600 "$home/.standalone-fixture-smoke"

# setup invokes the installed package's browser install playwright path.
node "$cli" setup --non-interactive > "$tmp/setup.out"
# Doctor must run and honestly report unconfigured model/backend on a fresh install.
if node "$cli" doctor > "$tmp/doctor.json" 2>&1; then
  echo "fresh doctor unexpectedly reported fully ready" >&2
  exit 1
fi
grep 'model provider is not configured' "$tmp/doctor.json" >/dev/null
grep 'browser backend is not configured' "$tmp/doctor.json" >/dev/null

node "$cli" profile create synthetic --target "Synthetic Platform Engineer" >/dev/null
import_id=$(node "$cli" profile import synthetic "$fixtures/profile-import.test.yaml" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).id))')
node "$cli" profile import accept synthetic "$import_id" --facts name,email,work,sponsor --actor synthetic-owner >/dev/null
node "$cli" profile activate synthetic >/dev/null

env -u HERMES_HOME -u HERMES_PROFILE -u HERMES_SESSION_ID node --input-type=module -e \
  "import { runStandaloneFixtureSmoke } from '$installed/dist/release/standalone-fixture-smoke.js'; console.log(JSON.stringify(await runStandaloneFixtureSmoke(process.env.JOBSCAN_HOME, '$fixtures')))" \
  > "$tmp/standalone-fixture-smoke.json"
node - "$tmp/standalone-fixture-smoke.json" <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const ids = report.adapters.map((item) => item.id);
const expected = ['greenhouse','ashby','lever','workable','smartrecruiters','eightfold','rippling'];
if (JSON.stringify(ids) !== JSON.stringify(expected)) throw new Error('registered adapter fixture coverage mismatch');
if (!report.adapters.every((item) => item.sharedEngine && item.tier !== 'production-ready')) throw new Error('adapter execution/readiness report mismatch');
if (!report.greenhouse.receiptValidated || !/^[a-f0-9]{64}$/.test(report.greenhouse.receiptHash)) throw new Error('Greenhouse receipt/hash missing');
for (const key of ['jobs','applications','receipts']) if (report.restart[`${key}Before`] !== report.restart[`${key}After`]) throw new Error(`restart dedupe failed for ${key}`);
if (!report.permissions.private) throw new Error('private permissions failed');
NODE

# Re-run through a newly opened process against the same durable home. Exact counts
# prove restart persistence and that fixture replay cannot duplicate work/receipts.
node --input-type=module -e \
  "import { runStandaloneFixtureSmoke } from '$installed/dist/release/standalone-fixture-smoke.js'; console.log(JSON.stringify(await runStandaloneFixtureSmoke(process.env.JOBSCAN_HOME, '$fixtures')))" \
  > "$tmp/standalone-fixture-restart.json"
node - "$tmp/standalone-fixture-restart.json" <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (report.restart.jobsAfter !== 7 || report.restart.applicationsAfter !== 7 || report.restart.receiptsAfter !== 7)
  throw new Error('installed-package restart replay produced duplicate durable state');
NODE

node "$cli" apply --profile synthetic --dry-run > "$tmp/dry-run.json"
grep '"dryRun": true' "$tmp/dry-run.json" >/dev/null
grep '"provider": "greenhouse"' <(node "$cli" jobs) >/dev/null
[[ $(node "$cli" status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s).jobs)))') == 7 ]]
[[ -f "$installed/src/browser/workers/camoufox_worker.py" ]]
python3 -m py_compile "$installed/src/browser/workers/camoufox_worker.py"

echo "pack smoke passed: installed package only, Hermes absent, 7 adapters, receipt/hash/private permissions/restart dedupe verified"
