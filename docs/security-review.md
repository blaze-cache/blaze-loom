# Security review — 0.4.0

**Version:** `0.4.0` (pre-release)
**Date:** 2026-12-21
**Relates to:** [v0.4.0 plan](plan/0.4.0.md) (M6, task 7), [ADR-0001](decisions/0001-abi-strategy.md) (flat ABI safety model), [ADR-0007](decisions/0007-result-and-view-encoding.md), [ADR-0009](decisions/0009-key-type.md)

Scope: this repository's boundary code (`src/abi.rs`, `arena.rs`, `cache.rs`, `record.rs`,
`scratch.rs`, `clock.rs`, `lib.rs`), the dependency graph and the release wasm artifact. The
vendored `src/engine/` is upstream code and `#![forbid(unsafe_code)]`; it is covered by the
engine's own tests, not re-reviewed here.

## Artifact facts (measured 2026-12-21)

| Fact | Value |
|---|---|
| wasm imports | **none** (`WebAssembly.Module.imports()` is `[]`) |
| Exports | 52 (`ABI_VERSION = 2`) |
| Initial memory | 17 pages (~1.1 MiB: the 1 MiB arena plus scratch/metadata) |
| `unsafe` blocks/calls in this crate | none — the only exception is one `#[no_mangle]` attribute per export |
| Direct dependencies | `foldhash 0.2.0`, `serde 1.0.229`, `smallvec 1.16.6` (6 crates incl. proc-macro helpers) |
| Tracked secrets/credentials | none found (`git ls-files` scan) |

## Threat model

The host (JavaScript) is **untrusted**: every `(ptr, len)` it passes is hostile input. The wasm
sandbox protects the host from the module, not the module from the host, so the goal is: no
trap, no out-of-bounds read/write, no forged success, no unbounded allocation from host input.

## Findings

| # | Area | Result |
|---|---|---|
| 1 | Host pointer handling | **Pass.** Every pointer/length is validated against the arena or scratch before use (`off_of`: null zone, checked add, bounds). Output buffers are validated before any write. A bad pointer is a code, never a trap. |
| 2 | Record decoding | **Pass.** List counts are bounded by the record length *before* allocating; offsets must be monotonic, in bounds and end the payload; every field uses checked arithmetic; trailing bytes are rejected. |
3 | String/tag decoding | **Pass.** UTF-8 is validated at every boundary (`read_key`, tags, scratch tags); malformed data is `BAD_ARG`, never a lossy decode. |
| 4 | Integer overflow | **Pass.** `checked_add`/`checked_mul` on all length math; `u32` lengths are only widened to `usize` (on wasm32 they are the same width). |
| 5 | Allocation bounds | **Pass.** Arena is fixed at 1 MiB (never reallocates, so live pointers stay valid); each scratch region is capped at 1 MiB and returns `0` over the cap; entry capacity comes from the config and only reserves 1024 buckets up front, growing as entries are actually inserted. |
| 6 | Handle / id reuse | **Pass.** The runtime's `RefStore` is a monotonic `u32` allocator over a `Map`, with `FinalizationRegistry` reclamation and `DanglingRef` on reuse; engine entry ids are monotonic and not reused until `u32` wrap; closed cache ids keep a tombstone so they report `Closed`, never `BadArg`. |
| 7 | View lifetime | **Pass.** Views are rebuilt from the current `memory.buffer` and checked against `__blaze_generation`; the runtime snapshots live views before any mutation (including raw mutations that allocate nothing). |
| 8 | Key redaction | **Pass (by omission).** The crate has no logging and no `Debug` output of keys; error codes carry no key content. Drop records and meta records hand keys back to the host by design. |
| 9 | Clock | **Low risk.** `__blaze_tick` accepts any `f64`, saturating to `u64` nanoseconds. A non-monotonic host can keep entries from expiring, but cannot cause UB or a trap. Documented as host responsibility in ADR-0002. |
| 10 | Supply chain | **Open.** `serde_derive 1.0.229` is yanked upstream (the lockfile pin still builds and is recorded in `engine-provenance.md`). This repo has no SBOM and `cargo audit` has not been run here. |
| 11 | Panics | **Pass.** No `unwrap`/`expect`/`panic!` outside tests in the boundary code; release builds are `panic = "abort"`, so a panic cannot unwind into the host. |

## Open items before publishing

1. Run `cargo audit` (and regenerate the SBOM with the monorepo tooling) against this lockfile.
2. Refresh the yanked `serde` pin when the engine provenance permits a re-sync.
3. Re-run this review after the browser matrix lands (browser-specific memory/view behaviour).
