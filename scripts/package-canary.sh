#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: package-canary.sh --tarball <exact.tgz> --home <fresh-home> --manifest <exact.json> --authorize-exact-target <manifest-sha256>" >&2
  exit 64
}

tarball=""
home=""
manifest=""
authorized_digest=""
while (($#)); do
  case "$1" in
    --tarball) tarball=${2:-}; shift 2 ;;
    --home) home=${2:-}; shift 2 ;;
    --manifest) manifest=${2:-}; shift 2 ;;
    --authorize-exact-target) authorized_digest=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done

[[ "$authorized_digest" =~ ^[a-f0-9]{64}$ ]] || { echo "explicit --authorize-exact-target manifest digest is required" >&2; exit 65; }
[[ -n "$tarball" && -n "$home" && -n "$manifest" ]] || usage
tarball=$(realpath "$tarball")
manifest=$(realpath "$manifest")
[[ -f "$tarball" && "$tarball" == *.tgz ]] || { echo "exact tarball path is invalid" >&2; exit 66; }
[[ -f "$manifest" ]] || { echo "exact target manifest is invalid" >&2; exit 66; }
[[ ! -e "$home" ]] || { echo "JOBSCAN_HOME must be fresh and absent" >&2; exit 66; }
home=$(realpath -m "$home")
manifest_dir=$(dirname "$manifest")
snapshot_dir=$(mktemp -d "${TMPDIR:-/tmp}/jobscan-canary-manifest.XXXXXX")
prefix=""
cleanup() { rm -rf "$snapshot_dir"; [[ -z "$prefix" ]] || rm -rf "$prefix"; }
trap cleanup EXIT INT TERM
manifest_snapshot="$snapshot_dir/manifest.json"
(umask 077; cat -- "$manifest" > "$manifest_snapshot")
actual_manifest_digest=$(sha256sum "$manifest_snapshot" | cut -d' ' -f1)
[[ "$actual_manifest_digest" == "$authorized_digest" ]] || { echo "exact-target authorization digest mismatch" >&2; exit 67; }

validation=$(node - "$manifest_snapshot" "$manifest_dir" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const manifestSnapshot = process.argv[2];
const manifestDirectory = process.argv[3];
const value = JSON.parse(fs.readFileSync(manifestSnapshot, 'utf8'));
for (const key of ['schemaVersion','authorized','adapterId','active','eligibility','employer','title','requisition','wrapperCanonicalUrl','providerUrl','providerJobId','profileId','profileSlug','profileVersion','resumePath','resumeSha256','backend','quota','issuedAtUtc','expiresAtUtc']) {
  if (value[key] === undefined || value[key] === '') throw new Error(`manifest ${key} is required`);
}
const now = Date.now();
const issued = Date.parse(value.issuedAtUtc);
const expires = Date.parse(value.expiresAtUtc);
const maximumLifetimeMs = 15 * 60 * 1000;
const canonicalUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
if (!Number.isFinite(issued) || !Number.isFinite(expires) ||
    !canonicalUtc.test(value.issuedAtUtc) || !canonicalUtc.test(value.expiresAtUtc) ||
    new Date(issued).toISOString() !== value.issuedAtUtc || new Date(expires).toISOString() !== value.expiresAtUtc) {
  throw new Error('manifest time bounds must be canonical ISO-8601 UTC timestamps');
}
if (issued > now) throw new Error('manifest authorization is future-issued');
if (expires <= now) throw new Error('manifest authorization is expired');
if (expires <= issued || expires - issued > maximumLifetimeMs || now - issued > maximumLifetimeMs) throw new Error('manifest authorization is stale or exceeds the 15-minute maximum lifetime');
if (value.schemaVersion !== 1 || value.authorized !== true || value.adapterId !== 'greenhouse' || value.active !== true || value.eligibility !== 'eligible') throw new Error('manifest exact canary authority is invalid');
if (value.quota !== 1) throw new Error('manifest quota must equal 1');
if (!Number.isInteger(value.profileVersion) || value.profileVersion < 1) throw new Error('manifest profileVersion must be positive');
const url = new URL(value.wrapperCanonicalUrl);
if (url.protocol !== 'https:') throw new Error('manifest wrapperCanonicalUrl must be https');
const providerUrl = new URL(value.providerUrl);
if (providerUrl.protocol !== 'https:' || !providerUrl.hostname.endsWith('greenhouse.io')) throw new Error('manifest providerUrl must be Greenhouse https');
const providerJobId = providerUrl.searchParams.get('job_id') || providerUrl.pathname.match(/\/jobs\/([^/?#]+)/)?.[1];
if (providerJobId !== value.providerJobId) throw new Error('manifest provider job ID mismatch');
if (!['playwright','camofox'].includes(value.backend)) throw new Error('manifest backend must be playwright or camofox');
const canonicalManifestDirectory = fs.realpathSync(manifestDirectory);
const requestedResume = path.resolve(canonicalManifestDirectory, value.resumePath);
const resume = fs.realpathSync(requestedResume);
const relative = path.relative(canonicalManifestDirectory, resume);
if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('resume must remain under manifest directory');
const actual = crypto.createHash('sha256').update(fs.readFileSync(resume)).digest('hex');
if (actual !== value.resumeSha256) throw new Error('resume SHA-256 mismatch');
process.stdout.write(JSON.stringify({...value, resumePath: resume}));
NODE
) || { echo "canary manifest validation failed" >&2; exit 67; }

prefix=$(mktemp -d "${TMPDIR:-/tmp}/jobscan-canary-prefix.XXXXXX")
mkdir -m 700 "$home"
printf '%s\n' "$validation" > "$home/authorized-target.json"
chmod 600 "$home/authorized-target.json"

npm install --ignore-scripts --prefix "$prefix" "$tarball" >/dev/null
installed="$prefix/node_modules/jobscan-agent"
[[ -f "$installed/dist/cli.js" ]] || { echo "installed package CLI is missing" >&2; exit 68; }
node "$installed/dist/cli.js" --home "$home" init >/dev/null
node "$installed/dist/cli.js" --home "$home" start --check > "$home/control-plane-check.json"
chmod 600 "$home/control-plane-check.json"

(umask 077; node "$installed/dist/cli.js" --home "$home" canary submit \
  --authorization-file "$home/authorized-target.json" \
  --authorize-exact-target "$(sha256sum "$home/authorized-target.json" | cut -d' ' -f1)" > "$home/canary-result.json")
chmod 600 "$home/canary-result.json"
echo "canary package installed and exact target command completed"
