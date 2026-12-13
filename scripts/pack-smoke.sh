#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pkg=$(npm pack --silent)
npm install --prefix "$tmp" "$root/$pkg" >/dev/null
if command -v hermes >/dev/null 2>&1; then
  mkdir "$tmp/no-hermes-bin"
  for cmd in node npm grep rm; do ln -s "$(command -v "$cmd")" "$tmp/no-hermes-bin/$cmd"; done
  export PATH="$tmp/no-hermes-bin"
fi
home="$tmp/home"
node "$tmp/node_modules/jobscan-agent/dist/cli.js" --home "$home" init >/dev/null
node "$tmp/node_modules/jobscan-agent/dist/cli.js" --home "$home" status | grep '"jobs": 0' >/dev/null
node "$tmp/node_modules/jobscan-agent/dist/cli.js" --home "$home" start --check | grep '"ready": true' >/dev/null
rm -f "$root/$pkg"
echo "pack smoke passed"
