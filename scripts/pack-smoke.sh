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
guided_home="$tmp/guided-home"
fixture_home="$tmp/fixture-home"
mkdir -m 700 "$prefix"
npm install --ignore-scripts --prefix "$prefix" "$root/$pkg" >/dev/null
installed="$prefix/node_modules/jobscan-agent"
cli="$installed/dist/cli.js"
fixtures="$installed/fixtures/standalone"
[[ -f "$cli" && -d "$fixtures" ]]
[[ -x "$installed/scripts/package-canary.sh" ]]

mkdir -m 700 "$tmp/no-hermes-bin"
for cmd in node npm grep rm mkdir chmod python3 env stat cat cp sed; do
  command -v "$cmd" >/dev/null && ln -s "$(command -v "$cmd")" "$tmp/no-hermes-bin/$cmd"
done
[[ ! -e "$tmp/no-hermes-bin/hermes" ]]
export PATH="$tmp/no-hermes-bin"
unset HERMES_HOME HERMES_PROFILE HERMES_SESSION_ID HERMES_KANBAN_TASK HERMES_KANBAN_WORKSPACE || true
export JOBSCAN_HOME="$home"
mkdir -m 700 "$home"

cat > "$tmp/fake-python" <<'PYTHON'
#!/bin/sh
if [ "$1" = "--version" ]; then exit 0; fi
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then mkdir -p "$3/bin"; cp "$0" "$3/bin/python"; exit 0; fi
if [ "$1" = "-m" ]; then exit 0; fi
if [ "$1" = "-c" ]; then printf '0.5.11\n'; exit 0; fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"op":"open"'*) printf '{"id":"%s","ok":true,"result":{"available":true}}\n' "$id" ;;
    *'"op":"close"'*) printf '{"id":"%s","ok":true,"result":{}}\n' "$id"; exit 0 ;;
  esac
done
PYTHON
chmod 700 "$tmp/fake-python"

# Keep the package smoke bounded to its existing Playwright fixture path; the CLI
# integration suite exercises the managed Camofox default install.
node "$cli" setup --non-interactive --backend playwright > "$tmp/setup.out"
# The public first-run evaluation verifies the installed browser while keeping
# strict identity/model readiness gated for configured use.
node "$cli" doctor --evaluation > "$tmp/doctor.json"
grep '"ok": true' "$tmp/doctor.json" >/dev/null
grep 'placeholder identity' "$tmp/doctor.json" >/dev/null
grep 'model provider is not required for application-disabled evaluation' "$tmp/doctor.json" >/dev/null
grep 'Playwright Chromium launched with sandbox enabled' "$tmp/doctor.json" >/dev/null

printf '%s\n' \
  'platform-director' 'Platform Director' \
  'Synthetic Candidate' "candidate$(printf @)example.test" 'Seattle, WA' yes no \
  'Remote' yes no "$fixtures/resume.test.txt" yes yes \
  'openai-compatible' 'synthetic-model' 'https://models.example.test/v1' \
  'synthetic-package-key' yes \
  | JOBSCAN_HOME="$guided_home" node "$cli" setup --python "$tmp/fake-python" > "$tmp/guided.out"
grep 'Profile platform-director created and activated' "$tmp/guided.out" >/dev/null
grep 'profile validate platform-director --for resume' "$tmp/guided.out" >/dev/null
grep 'Profile readiness does not imply source, model, or application readiness' "$tmp/guided.out" >/dev/null
grep 'API key <configured, hidden>' "$tmp/guided.out" >/dev/null
! grep 'synthetic-package-key' "$tmp/guided.out" "$guided_home/config.yaml"
JOBSCAN_HOME="$guided_home" node "$cli" apply --dry-run > "$tmp/guided-dry-run.json"
grep '"dryRun": true' "$tmp/guided-dry-run.json" >/dev/null
[[ "$(stat -c '%a' "$guided_home")" = 700 ]]
[[ -f "$guided_home/runtime/camofox/manifest.json" ]]
grep '"runtime": "camofox"' "$guided_home/runtime/camofox/manifest.json" >/dev/null
for file in config.yaml candidate.yaml resume.md jobscan.db; do
  [[ "$(stat -c '%a' "$guided_home/$file")" = 600 ]]
done
! grep -Ei 'Source URL:|Browser backend:|Notifications:|Enable autonomous|Application policy:' "$tmp/guided.out"

node "$cli" profile create synthetic --target "Synthetic Platform Engineer" >/dev/null
import_id=$(node "$cli" profile import synthetic "$fixtures/profile-import.test.yaml" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).id))')
node "$cli" profile import accept synthetic "$import_id" --facts name,email,work,sponsor --actor synthetic-owner >/dev/null
node "$cli" profile activate synthetic >/dev/null

env -u HERMES_HOME -u HERMES_PROFILE -u HERMES_SESSION_ID node --input-type=module -e \
  "import { runStandaloneFixtureSmoke } from '$installed/dist/release/standalone-fixture-smoke.js'; console.log(JSON.stringify(await runStandaloneFixtureSmoke('$fixture_home', '$fixtures')))" \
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
if (JSON.stringify(report.restart.tablesBefore) !== JSON.stringify(report.restart.tablesAfter)) throw new Error('restart/rescan changed durable tables');
if (Object.keys(report.restart.tablesBefore).length < 10) throw new Error('durable table coverage is incomplete');
if (!report.permissions.private) throw new Error('private permissions failed');
NODE

node "$cli" apply --profile synthetic --dry-run > "$tmp/dry-run.json"
grep '"dryRun": true' "$tmp/dry-run.json" >/dev/null
[[ -f "$installed/src/browser/workers/camoufox_worker.py" ]]
python3 -m py_compile "$installed/src/browser/workers/camoufox_worker.py"

echo "pack smoke passed: installed package only, Hermes absent, 7 adapters, receipt/hash/private permissions/all-table restart-rescan dedupe verified"
