#!/usr/bin/env sh
# Build the Vite example against the packed tarball. Release-time check — the
# gate runs only examples/node (browser/Playwright coverage lands in 0.4.0).
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
EXAMPLE="$ROOT/examples/vite"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# The gate assembles dist/ first; a standalone run builds it on demand.
test -f "$ROOT/dist/index.js" || sh "$ROOT/scripts/build.sh"

cd "$ROOT"
TARBALL=$(npm pack --pack-destination "$WORK" | tail -n 1)
printf 'example-vite: installing %s\n' "$TARBALL"

cd "$EXAMPLE"
npm install --no-save --no-package-lock --no-audit --no-fund "$WORK/$TARBALL" >/dev/null
npx vite build
node smoke.mjs
