# ADR-0006: Shipping the package (D5)

**Status:** accepted for 0.3.0
**Date:** 2026-12-04
**Deciders:** blaze-cache maintainers
**Relates to:** [v0.3.0 plan](../plan/0.3.0.md), [ADR-0001](0001-abi-strategy.md) (flat ABI),
[ADR-0004](0004-abi-v2.md) (`loom-abi-v2`), [Roadmap to adoption](../plan/ADOPTION-ROADMAP.md)
(D5, §6 versioning)

## Context

0.2.0 produces a `.wasm` and hand-written JS checks, but nothing installable: no
`package.json`, no `LICENSE` file, no generated bindings, no `dist/`. D5 asks how a project
actually gets the engine:

1. **New npm package from this repo** — one published source of truth; consumers
   `npm install` typed bindings + wasm; the monorepo depends on it in Phase 4.
2. **Artifacts copied into the monorepo** (`packages/core/pkg`) — no new package, but the
   monorepo becomes the de-facto distribution channel and this repo ships nothing consumable
   on its own.

The roadmap recommends (a) with (b) as a dev-time fallback. This ADR pins the concrete
packaging contract — name, versioning, file map — so M4 implements one shape, not a choice.

## Decision

**Option (a): this repo publishes the npm package; a copy step is at most a dev-time aid.**

### Package contract

* **Name:** `@blaze-cache/wasm`.
* **Version:** `0.3.0`, **lockstep with the crate** — one schema version = one crate version =
  one npm version (roadmap §6). `Cargo.toml` and `package.json` bump together in M6, and any
  future `ABI_VERSION` bump ships in both.
* **Module shape:** ESM only — `"type": "module"`, `"sideEffects": false`, typed `exports`:
  `"."` → `dist/index.js` + `dist/index.d.ts`. No CJS build, no bundler plugin, no
  wasm-bindgen dependency (the whole point of the flat ABI).
* **`files`:** `dist/` (runtime + `bindings.mjs` + `index.d.ts` + `blaze_cache_wasm.wasm`),
  `LICENSE`, `README.md`.
* **Build pipeline (one script):** `cargo build --release --target wasm32-unknown-unknown` →
  `wasm-opt -Oz` → `node tools/loom-generate.mjs` → `tsc` → copy wasm + generated bindings
  into `dist/`. The wasm in the tarball is the same optimized artifact the Rust gate checks.
* **`LICENSE`:** add the MIT text the crate already declares (`license = "MIT"`); `npm pack`
  and crates.io both gate on it.
* **Publishing gate, not publishing:** M4–M6 validate with `npm pack --dry-run` content
  assertions inside `scripts/pre-publish.sh`. An actual `npm publish` is a separate, explicit
  release decision — never a side effect of a green gate.

**Option (b) is demoted to:** an optional dev script that copies `dist/` into
`../blaze-cache/packages/core/pkg/` while Phase 4 integration is in progress. It never
publishes and never becomes the source of truth.

## Consequences

* Greenfield projects get one dependency: typed ESM + raw `.wasm`, usable in Node and Vite
  with no plugin — the roadmap's Phase 2 exit criteria are testable against a tarball.
* Version drift between crate and package becomes a *build failure* (lockstep + generated
  expected-ABI embedding), not a support question.
* This repo owns its release cadence; the monorepo (Phase 4) depends on a published artifact
  instead of a relative path, which is exactly what "distributable" means in §0 of the roadmap.
* npm scope/access is still unverified — hence dry-run gating now, publish as an explicit
  later step.
