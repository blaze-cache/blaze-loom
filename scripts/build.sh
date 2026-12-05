#!/usr/bin/env sh
# ADR-0006 build pipeline: cargo release → wasm-opt -Oz → loom-generate → tsc → dist/.
# Produces exactly the file set `tools/check-pack.mjs` asserts and `files` ships.
set -eu

# The engine is the artifact; binaryen is a build prerequisite (same as pre-publish:
# CI installs it via apt, locally `brew install binaryen`).
command -v wasm-opt >/dev/null 2>&1 || {
  printf 'build: wasm-opt not found — install binaryen (brew install binaryen; CI: apt-get install binaryen)\n' >&2
  exit 1
}

# 1. The engine, release profile, then optimized in place — via a temp file so a
#    mid-write failure can never truncate the artifact.
cargo build --release --target wasm32-unknown-unknown
RELEASE=target/wasm32-unknown-unknown/release/blaze_cache_wasm.wasm
wasm-opt -Oz "$RELEASE" -o "$RELEASE.opt"
mv "$RELEASE.opt" "$RELEASE"
printf 'build: wasm-opt -Oz %s bytes\n' "$(wc -c < "$RELEASE" | tr -d ' ')"

# 2. Bindings + public types from the contract (`blaze-v2.loom`), regenerated so the
#    package can never ship a stale `generated/`. Determinism is the gate's job
#    (`loom-generate --check`), this step just produces the current output.
node tools/loom-generate.mjs

# 3. Typecheck + emit JS and declarations (`rewriteRelativeImportExtensions` rewrites
#    `.ts` → `.js` in the JS emit). `rm -rf` first so a renamed/removed source file
#    can never leave a stale artifact behind.
rm -rf dist
npx -y -p typescript@5.7 tsc -p tsconfig.build.json

# 4. Assemble dist/: tsc emitted `index.*` and `js/runtime/*`; the flat bindings, the
#    ABI oracle and the engine are copied in at their original relative positions —
#    the runtime imports `../abi-contract.mjs` and `../../generated/bindings.mjs`,
#    so the layout is part of the contract, not an accident.
mkdir -p dist/generated dist/js
cp generated/bindings.mjs generated/bindings.d.mts generated/api.d.ts dist/generated/
cp js/abi-contract.mjs js/abi-contract.d.mts dist/js/
cp "$RELEASE" dist/blaze_cache_wasm.wasm

printf 'build: dist/ assembled (%s files)\n' "$(find dist -type f | wc -l | tr -d ' ')"
