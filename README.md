# blaze-cache-wasm

An **independent** Rust project that will become Blaze Cache's future WebAssembly binding layer.

It is deliberately separate from the current monorepo crate (`blaze-cache/crates/blaze-cache-wasm`)
and does not depend on the `wasm-bindgen` glue used there. The binding is a flat raw ABI
(`loom-abi-v2`, `ABI_VERSION = 2`) with no generated glue — see
[`docs/decisions/0004-abi-v2.md`](docs/decisions/0004-abi-v2.md) and
[`docs/plan/0.2.0.md`](docs/plan/0.2.0.md). The full path from this foundation to a drop-in
engine for our projects is in
[`docs/plan/ADOPTION-ROADMAP.md`](docs/plan/ADOPTION-ROADMAP.md).

## Status

`0.4.0-beta.1` is the current pre-release (Phase 3 of the roadmap): full method parity
(55 rows in [`docs/parity.md`](docs/parity.md)) over `ABI_VERSION = 2` (UTF-8 string keys,
[ADR-0009](docs/decisions/0009-key-type.md)). The crate builds an **npm package**,
`@blaze-cache/wasm`, which ships the typed TypeScript runtime (`js/runtime/`),
schema-generated bindings (`generated/`, emitted from `docs/decisions/blaze-v2.loom` by
`tools/loom-generate.mjs`), the optimized wasm module and the `LICENSE` the crate always
declared: installing the packed tarball gives a greenfield project `createBlazeCache()` with
object round-trips **by reference**, bytes round-trips as **live views**, and
`AbortSignal`-cancellable `get()`, with no wasm-bindgen, no bundler plugin and no unsafe code.
The generator, the runtime and the package are pinned on paper by
[ADR-0005](docs/decisions/0005-async-get.md) and [ADR-0006](docs/decisions/0006-npm-package.md).

**Not in a registry yet.** There is still no crates.io or npm release, not even an earlier
beta or RC: releases are git tags only (`0.1.0`, `0.2.0`, `0.3.0`, `0.4.0-alpha.1`), and
`0.4.0-beta.1` is prepared and gate-checked for the first npm pre-release. Until it is
published, install from the repository or the packed tarball. The `0.3.0` release record is
in [`docs/plan/0.3.0.md`](docs/plan/0.3.0.md#release-record) and the `0.4.0` plan in
[`docs/plan/0.4.0.md`](docs/plan/0.4.0.md).

## Layout

```text
Cargo.toml                       crate manifest (no wasm-bindgen; flat ABI only)
rust-toolchain.toml              stable + wasm32-unknown-unknown + rustfmt/clippy
LICENSE                          MIT license text (crates.io + npm both require it)
package.json                     @blaze-cache/wasm manifest (ESM exports, files map)
index.ts                         npm package entry (the public surface re-exports)
tsconfig.json                    strict typecheck config (NodeNext, noEmit)
tsconfig.build.json              declaration + JS emit for dist/
src/lib.rs                       crate root, safety policy, ABI_VERSION
src/abi.rs                       every #[no_mangle] export + the shared ErrorCode enum
src/arena.rs                     fixed-capacity scratch arena (bounds-checked host pointers)
src/cache.rs                     ids, slots, generations — the registry behind the exports
src/clock.rs                     host-driven monotonic clock (__blaze_tick; ADR-0002)
src/engine/                      vendored blaze-cache-core snapshot (ADR-0002)
tests/abi.rs                     external-consumer property tests for the flat surface
generated/                       schema-derived bindings — committed, never hand-edited
tools/loom-generate.mjs          blaze-v2.loom → bindings + api.d.ts generator (--check)
tools/check-pack.mjs             npm pack content assertion (the ADR-0006 file map)
js/abi-contract.mjs              hand-maintained ABI oracle (independent of the generator)
js/abi-check.mjs                 contract check: export set, version, error codes, generation
js/harness.mjs                   end-to-end round-trip against the release module
js/runtime/                      typed TypeScript runtime (ADR-0005): BlazeCache, views, handles
js/test/                         node --test suite for the runtime and the generator
scripts/sync-core.sh             re-vendor the pinned engine snapshot
scripts/build.sh                 ADR-0006 pipeline: cargo → wasm-opt → generate → tsc → dist/
scripts/pre-publish.sh           the full gate: Rust + JS + package + example
.github/workflows/ci.yml         the same gate on two jobs: Rust + a Node LTS matrix
examples/node/                   plain-Node ESM example on the packed tarball (runs in the gate)
examples/vite/                   Vite browser example — createBlazeCache({ wasmUrl })
docs/README.md                   documentation index
docs/plan/0.1.0.md                v0.1.0 project plan
docs/plan/0.2.0.md                v0.2.0 project plan
docs/plan/0.3.0.md                v0.3.0 project plan (current release)
docs/decisions/0001-abi-strategy.md  ADR: flat raw ABI + schema generator
docs/decisions/0005-async-get.md     ADR-0005: async get lowers to TS (D4)
docs/decisions/0006-npm-package.md   ADR-0006: shipping the package (D5)
docs/decisions/blaze.loom         the frozen loom-abi-v1 contract
docs/decisions/blaze-v2.loom      the loom-abi-v2 contract (0.2.0+)
docs/decisions/m3-spike.md        four-arm ABI benchmark results and decision
spike/m3/                          M3 arms, harness and reproducible build script
```

## Build & test

```sh
cargo test --locked                          # host tests (engine + ABI property tests)
cargo fmt --all --check
cargo clippy --all-targets -- -D warnings
node js/abi-check.mjs                # contract: export set, ABI_VERSION == 2, error codes
node js/harness.mjs                  # end-to-end: Ref + bytes round-trip through the release wasm
node tools/loom-generate.mjs --check # generated/ matches blaze-v2.loom (deterministic, no diff)
npx -y -p typescript@5.7 tsc --noEmit        # typecheck the runtime + package entry
node --test 'js/test/**/*.test.mjs'          # runtime + generator test suite
sh scripts/build.sh                  # assemble dist/ (wasm + bindings + typed runtime)
node tools/check-pack.mjs            # npm pack ships exactly the ADR-0006 file map
sh examples/node/run.sh              # plain-Node example on the packed tarball
sh scripts/pre-publish.sh            # the full gate (adds wasm-opt -Oz + dry-run packaging)
```

The `wasm32-unknown-unknown` target and the components above are declared in
`rust-toolchain.toml`, so rustup installs them automatically on first use. `wasm-opt`
(binaryen) is needed for the release gate's `-Oz` step — `brew install binaryen`. The
integration tests in `tests/abi.rs` link against the crate as an external consumer would, so
the exported surface is checked independently of the crate's own unit tests.

The JS side has no installed dependencies: `typescript` is fetched pinned by `npx`, and the
runtime suite runs on Node's built-in test runner (Node ≥ 22.18, which strips `.ts` types by
default — the suite imports the TypeScript sources directly).

## Before publishing

Run `sh scripts/pre-publish.sh`. It runs the same checks as the pre-push hook, builds the
`wasm32-unknown-unknown` target in both profiles, optimizes the release module with
`wasm-opt -Oz`, runs the JS contract check and the end-to-end harness against that exact
artifact, then the JS half: generator determinism, typecheck, the runtime suite, package
assembly (`scripts/build.sh`), the `npm pack` content assertion, and the plain-Node example
run against the packed tarball. It finishes by verifying `cargo tree` shows no monorepo crate
dependency, then packaging the crate and doing a `cargo publish --dry-run`. The dry runs
verify the contents and build them in a clean directory; they do **not** upload anything.

CI runs the same script on two jobs — a Rust job and a Node LTS matrix — so a red build
cannot be published.

Publishing itself is always a separate, explicit decision: `cargo publish` for the crate and
`npm publish` for `@blaze-cache/wasm` (additionally guarded by `"private": true`) are never
side effects of a green gate.

## Git hooks

The repository ships dependency-free Git hooks in `.githooks/`:

* `commit-msg` — Conventional Commits check (`scripts/check-commit-msg.sh`), no npm needed.
* `pre-push` — the fast subset of the full gate: fmt, clippy `-D warnings`, tests, the
  release wasm build, `abi-check`, generator `--check`, typecheck and the JS test suite.
  Every branch is gated the same way; the full gate runs in CI.

To enable them in a clone, run `git config core.hooksPath .githooks` once.

## Community

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md). Please read it before
opening issues or pull requests.
