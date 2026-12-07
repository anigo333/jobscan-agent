#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pkg=$(npm pack --silent)
npm install --prefix "$tmp" "$root/$pkg" >/dev/null
home="$tmp/home"
node "$tmp/node_modules/jobscan-agent/dist/cli.js" --home "$home" init >/dev/null
node "$tmp/node_modules/jobscan-agent/dist/cli.js" --home "$home" status | grep '"jobs": 0' >/dev/null
rm -f "$root/$pkg"
echo "pack smoke passed"
