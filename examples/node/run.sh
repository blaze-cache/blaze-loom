#!/usr/bin/env sh
# Pack the repo and run this example against the *installed tarball* — the exact
# consumer path (no workspace links, no source imports).
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
EXAMPLE="$ROOT/examples/node"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# The gate assembles dist/ first; a standalone run builds it on demand.
test -f "$ROOT/dist/index.js" || sh "$ROOT/scripts/build.sh"

cd "$ROOT"
TARBALL=$(npm pack --pack-destination "$WORK" | tail -n 1)
printf 'example-node: installing %s\n' "$TARBALL"

cd "$EXAMPLE"
npm install --no-save --no-package-lock --no-audit --no-fund "$WORK/$TARBALL" >/dev/null
node main.mjs
