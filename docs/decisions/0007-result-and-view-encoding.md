# ADR-0007: Result and view encoding for the extended ABI (0.4.0 Q1/Q2)

**Status:** accepted for 0.4.0
**Date:** 2026-12-07
**Deciders:** blaze-cache maintainers
**Relates to:** [v0.4.0 plan](../plan/0.4.0.md), [parity matrix](../parity.md), [ADR-0001](0001-abi-strategy.md) (flat ABI, view rule), [ADR-0004](0004-abi-v2.md) (`loom-abi-v2`), [ADR-0005](0005-async-get.md) (runtime contract), [`blaze-v2.loom`](blaze-v2.loom)

## Context

43 of the 55 rows in [`docs/parity.md`](../parity.md) are still to be lowered. Unlike the 0.2.0
core (`bool`, `i32`, one value into an out-buffer), most of them return **variable-length
results**: lists of keys, tags, ids, metadata records, query rows and drop events. Two questions
must be answered once, before any export is written:

1. How does a variable-length result cross the boundary? The arena is epoch-reset (one
   arena-touching export per operation, see `src/arena.rs`), and `get_sync` already documents a
   probe mode (`out_ptr == 0 && out_cap == 0` writes only the length).
2. What does `getBytes` return? The monorepo binding hands back coordinates of engine-owned
   bytes (zero-copy view) and offers `getBytesCopy` for an owned copy; our `get_sync` only
   copies out through a host buffer.

The choice is also the `ABI_VERSION` decision: additive exports keep `1`, changed signatures
force `2`.

## Decision

### 1. One out-buffer protocol for every variable-length result

Every export that returns more than a scalar ends with:

```
…, out_ptr: u32, out_cap: u32, out_len_ptr: u32) -> i32
```

and follows the `get_sync` contract exactly:

* **Probe** (`out_ptr == 0 && out_cap == 0`): write the required byte length to `out_len_ptr`
  and return `OK` (or `MISS` for an absent key). Nothing else is written.
* **Write**: every pointer is validated before the cache is touched. If `out_cap` is smaller
  than the required length, write the required length to `out_len_ptr` and return `BAD_ARG` —
  never a partial record. On success write exactly the required bytes and the same length.
* The host owns the retry loop: probe → `__blaze_arena_alloc(len)` → call again. Callers that
  already know the size skip the probe. The runtime helper does this in one place.

Scalar results (`bool` as `u32`, counters, ids, `u32` flags) keep their plain return value; they
do not pay for an out-buffer.

### 2. Record layout

* **List:** `[u32 count][u32 offsets; count + 1][payload]`. Offsets are relative to the start
  of `payload`, non-decreasing, `offsets[0] = 0`, `offsets[count] = payload.len()`. An empty
  list is `count = 0`, `offsets = [0]`, empty payload.
* **Fixed-size lists** may omit the offset table (`[u32 count][elements…]`) when the element is
  fixed width; the schema says which form an entry uses.
* **String:** a UTF-8 byte range inside the payload. No NUL terminator, no alignment
  requirement (fields are decoded with `from_le_bytes` on slices).
* Nested records use the same encoding inline. Records never contain host pointers.
* **Validation is symmetric:** encode and decode both use checked arithmetic, bounds checks,
  UTF-8 validation and a trailing-bytes check. A malformed record is `BAD_ARG`, never a trap,
  and never a partially decoded value.

### 3. Epoch discipline is unchanged

Exactly one arena-touching export per call. The probe and the retry are two calls; the
`__blaze_arena_alloc` for the out-buffer between them consumes the previous reset, exactly like
`get_sync`'s documented probe mode. A result export arms the reset on entry and never resets
inside the call.

### 4. Bytes and views

* `getBytes` in 0.4.0 **copies** the stored bytes into the host out-buffer and returns a JS view
  over that region. Its lifetime is "until the next allocation" — the same contract the
  monorepo's current view gives its consumers.
* `getBytesCopy` returns a detached `Uint8Array` copy that survives everything.
* A true engine-owned zero-copy view is **deferred**: it needs a distinct, generation-guarded
  export and a measured justification from the M6 perf gate. It never silently changes what
  `getBytes` means.
* Every returned view is rebuilt at use time from the current `memory.buffer` and checked
  against `__blaze_generation`; a mismatch is `StaleView`.

### 5. `ABI_VERSION` stays `1`

* Every 0.4.0 change is a **new export**; no shipped signature or behaviour changes.
* The 0.2.0 export list and its behaviour are frozen and asserted by `js/abi-contract.mjs`. If a
  future change alters any of them, `ABI_VERSION` becomes `2` in the same commit — never a
  silent edit.
* Adding exports updates the expected export set and the generator, but not `ABI_VERSION`.

### 6. Error precedence

Ids, pointers, lengths and record shapes are validated **before** cache state, as `get_sync`
documents. `MISS` means exactly "key absent or expired". `BAD_ARG` never depends on presence.

## Consequences

* One encoder in Rust and one decoder in TypeScript, both emitted from the schema; no JSON on
  the hot path.
* A probe costs one extra boundary crossing only when the caller does not know the size;
  size-caching callers skip it.
* `getBytes` stays a copy in 0.4.0. The cost is visible in the M6 benchmarks; a view export is
  additive later if the budget demands it.
* Every new export must document which fields are written on each error path, and tests assert
  that a failed call never leaves a partial record.
