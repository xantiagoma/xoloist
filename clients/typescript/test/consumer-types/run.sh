#!/usr/bin/env bash
# Type-check test/consumer-types/check.ts the way a user's project sees xoloist: the packed
# package (dist/*.d.ts) installed with npm into a clean directory, so no workspace types leak in.
#
#   bun run build && test/consumer-types/run.sh [extra tsc args]
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

tarball="$(cd "$root" && npm pack --silent --ignore-scripts --pack-destination "$work")"

cd "$work"
npm init -y >/dev/null
npm pkg set type=module
npm install --no-audit --no-fund --ignore-scripts --loglevel=error "./$tarball" @types/node@22 typescript@5
cp "$here/check.ts" "$here/tsconfig.json" .

echo "typescript $(npx tsc -v)"
npx tsc -p tsconfig.json "$@"
echo "consumer types OK"
