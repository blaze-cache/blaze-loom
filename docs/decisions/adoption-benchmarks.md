# Adoption benchmarks — flat ABI vs wasm-bindgen

**Version:** `0.4.0` (pre-release)
**Date:** 2026-12-21
**Status:** measured — **hot-path budgets are NOT met**; remediation needed before adoption
**Relates to:** [v0.4.0 plan](../plan/0.4.0.md) (M6, task 6), [Roadmap to adoption](../plan/ADOPTION-ROADMAP.md) (Phase 3), [M3 spike](m3-spike.md), [parity matrix](../parity.md)

## Method

Node 24 on macOS (aarch64), warm JIT, median of 9 timed runs after a warmup pass,
`performance.now()` around a loop of 200 000 ops over 1 000 preloaded keys (capacity
10 000). Each engine runs in its own wasm instance in the same process. The workload is a
cache hit for `get`/`has`, and an overwrite for `set`.

Two baselines were measured because they answer different questions:

* **Raw glue** (`packages/core/pkg` wasm-bindgen class) — the lower bound of the current
  stack, not a fair target for our full runtime.
* **Core layer** (`packages/core/dist` `createCache`) — the fair comparison: the complete
  TypeScript layer the monorepo actually ships.

Reproduce the comparison with `node js/bench.mjs` (raw-glue baseline) plus the probe in this
document's history; the numbers below are the recorded run.

## Results (ns per op, lower is better)

| Workload | Raw glue | **Core layer (fair)** | Flat runtime | vs core |
|---|---:|---:|---:|---:|
| `has` | 45.2 | **44.8** | 211.5 | 4.7× slower |
| `get` (hit) | 66.3 | **93.4** | 482.9 | 5.2× slower |
| `set` (Ref, overwrite) | 119.9 | **133.8** | 513.9 | 3.8× slower |

### After the first optimization pass (2026-12-21, later the same day)

Cached key encoding, string key identity, a per-buffer `DataView`, `has_raw`, a probe-free
`Ref` read path, gated clock ticks, and removal of the `FinalizationRegistry` registration
(it could never fire: the handle map holds objects strongly):

| Workload | Before | After | Change |
|---|---:|---:|---:|
| `has` | 211.5 | 210.1 | ~0 |
| `get` (hit) | 482.9 | 360.3 | −25% |
| `set` (Ref, overwrite) | 513.9 | 492.5 | −4% |

Still 3–5× the core layer. The remaining cost is structural: per-op JS bookkeeping
(kind map, handle store, scratch management) that wasm-bindgen's thin glue does not pay.
Closing the 20% budget needs a design decision (thin the runtime further, or accept a
recorded exception), not more micro-tuning.

Earlier full-suite runs also showed `set 1KB bytes` and `get 1KB bytes` at ~0.3–0.5× of the
raw baseline, and the query page at ~0.5×. Tag invalidation is the one workload where the flat
runtime is dramatically *faster* (an indexed engine removal vs the legacy per-tag JS work).

## Where the time goes (measured micro-costs, flat runtime)

| Component (per op) | Cost |
|---|---:|
| `TextEncoder`/ASCII encode of the key | ~60 ns |
| `keyId` binary-string build (`String.fromCharCode` loop) | ~56 ns |
| `Map` lookup for the kind record | ~20–76 ns |
| one `DataView` allocation for a length word | ~45 ns |
| arena alloc + key copy | ~70 ns |
| one wasm call (engine lookup) | ~50 ns |
| `RefStore.alloc` + `FinalizationRegistry.register` (set only) | dominant in `set` |

The flat runtime does several things the legacy stack does not: it encodes keys in JS, keeps
a kind map and a Ref store with GC registration, probes before reading (for bytes), and ticks
the clock. Each is cheap alone; together they multiply the per-op cost.

## Assessment

* The project's performance thesis (raw ABI ≈ or better than wasm-bindgen) is **not
  demonstrated** for the full runtime. The M3 spike measured a bare `HashMap`, not this
  runtime, exactly as the roadmap warned.
* The 20% budget in the 0.4.0 plan is currently missed by a wide margin on every hot path.
* This does not affect correctness: the full gate is green. It affects the adoption case.

## Candidate remediations (not yet decided)

1. Cache encoded keys (bounded map) and use the original string as the kind-map identity,
   removing the per-op encode + `keyId` (~116 ns).
2. One persistent `DataView` per memory buffer instead of one per op (~45 ns).
3. Add `has_raw` and use the persistent key scratch for `has`/`delete` (removes an arena
   alloc + copy, ~70 ns).
4. Drop or defer `FinalizationRegistry` registration to a slow path (set path).
5. Re-run the gate after each change; if the gap cannot be closed, record an explicit ADR
   accepting the regression (or restricting the flat ABI to non-hot paths) before 0.5.0.
