#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"; rm -f "$root"/*.tgz' EXIT

patterns='(/home/[[:alnum:]_.-]+/|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY)'
markers=${JOBSCAN_PERSONAL_MARKERS:-}
scan_text() {
  local label=$1 file=$2
  if grep -EIn "$patterns" "$file"; then
    echo "privacy scan failed in $label" >&2
    return 1
  fi
  if [ -n "$markers" ] && grep -Fin -f <(printf '%s' "$markers" | tr ',' '\n') "$file"; then
    echo "personal marker scan failed in $label" >&2
    return 1
  fi
}

history="$tmp/history.txt"
while read -r commit; do
  git grep -Ih -e . "$commit" -- ':!package-lock.json' || true
done < <(git rev-list --all) >"$history"
scan_text "full Git history" "$history"

tarball=$(npm pack --silent)
mkdir "$tmp/package"
tar -xzf "$tarball" -C "$tmp/package"
find "$tmp/package" -type f -print0 | sort -z | xargs -0 grep -Ih -e . >"$tmp/tarball.txt" || true
scan_text "npm tarball" "$tmp/tarball.txt"
echo "privacy scan passed: $(git rev-list --count --all) commits and $tarball"
