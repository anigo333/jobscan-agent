#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
tmp=$(mktemp -d)
tarball=
trap 'rm -rf "$tmp"; [[ -z "$tarball" ]] || rm -f "$root/$tarball"' EXIT

node scripts/privacy-scan.mjs --surface working-release-inputs "$root"
node scripts/privacy-scan.mjs --git-history
tarball=$(npm pack --silent)
node scripts/privacy-scan.mjs --archive npm-tarball "$root/$tarball"

for surface in fixtures generated-logs logs; do
  [[ ! -e "$root/$surface" ]] || node scripts/privacy-scan.mjs --surface "$surface" "$root/$surface"
done

if [[ -n "${JOBSCAN_IMAGE_ARCHIVE:-}" ]]; then
  node scripts/privacy-scan.mjs --image-archive "$JOBSCAN_IMAGE_ARCHIVE"
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  image=jobscan-privacy-scan:local
  docker build --quiet --tag "$image" . >/dev/null
  docker save --output "$tmp/image.tar" "$image"
  node scripts/privacy-scan.mjs --image-archive "$tmp/image.tar"
else
  echo "privacy scan blocked: Docker unavailable and JOBSCAN_IMAGE_ARCHIVE not provided" >&2
  exit 2
fi
echo "privacy scan passed: source, history, npm tarball, fixtures/logs, image archive"
