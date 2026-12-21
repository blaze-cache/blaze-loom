# ADR-0009: Key type for query parity (Q6)

**Status:** accepted for 0.4.0
**Date:** 2026-12-21
**Deciders:** blaze-cache maintainers
**Relates to:** [v0.4.0 plan](../plan/0.4.0.md), [parity matrix](../parity.md), [ADR-0004](0004-abi-v2.md) (`loom-abi-v2`), [ADR-0007](0007-result-and-view-encoding.md) (`ABI_VERSION` rule), [ADR-0008](0008-record-shapes.md) (query records), [`blaze-v2.loom`](blaze-v2.loom)

## Context

The last three parity rows (`enableIndexes`, `queryKeys`, `queryCount`) are blocked because
the engine's query index only exists for `Cache<String, V>`:

```rust
impl<V> Cache<String, V> {
    pub fn enable_indexes(&mut self) { … }
    pub fn query_keys(&self, filter: &QueryFilter<'_>) -> Result<QueryKeysResult, QueryError> { … }
    pub fn query_count(&self, filter: &QueryFilter<'_>) -> Result<usize, QueryError> { … }
}
```

This crate's slot cache is `Cache<Vec<u8>, StoredValue>` (`src/cache.rs`), chosen so keys stay
opaque bytes and no UTF-8 work happens on the hot path. Two options were recorded in Q6:

1. **UTF-8 `String` keys at the ABI.** The cache matches the engine's query-capable shape.
2. **A scan shim.** Keep byte keys and reimplement the filter over `entries()`.

The consumer is `@blaze-cache/core`, whose keys are JavaScript strings (`&str` in the current
wasm-bindgen binding). Binary keys are an extension this crate added, not a consumer
requirement. ABI v2 was always allowed to bump again during Phase 3 (roadmap Phase 3, task 3);
this is that bump.

## Decision

**Option 1: keys are UTF-8 strings at the flat ABI.**

* The schema's `alias Key = buffer` becomes `alias Key = string`. The wire shape does not
  change (a pointer and a length), but the bytes must be valid UTF-8: anything else is
  `BAD_ARG`, never a lossy decode and never a trap.
* `SlotCache` becomes `Cache<String, StoredValue>`, and every registry path takes `&str`.
  Query then uses the engine's own index — no filter logic is reimplemented here.
* `ABI_VERSION` becomes `2` (the schema's `abi` line pins it). `loom-abi-v2` remains the
  contract family introduced in 0.2.0; version `2` marks the breaking key semantics. The
  runtime keeps `KeyInput = string | Uint8Array`, but a `Uint8Array` that is not valid UTF-8
  raises `LoomError('BadArg')` from the flat return code.
- The engine stays byte-faithful: nothing in `src/engine/` changes.

Option 2 is rejected. It would make query semantics ours to maintain (prefix, tag any/all/none,
TTL range, key allow-list, cursor ordering, total) and pay O(n) per query, exactly the cost the
monorepo's index exists to avoid. The roadmap's first rule is never reimplement the engine.

## Consequences

* All 55 parity rows can be lowered: the query group uses `enable_indexes`, `query_keys` and
  `query_count` directly.
* Binary keys stop being accepted. This is a breaking ABI change and is recorded as
  `ABI_VERSION = 2`; the previously tagged `0.3.0` keeps `ABI_VERSION = 1` and its byte-key
  behavior under `loom-abi-v2` as tagged.
- Every key entry point validates UTF-8 once; the engine then hashes a `String`. The extra
  validation is a scan the JS side already paid when it encoded the key.
* `entry_meta`/`entries_meta`/`keys`/query rows carry `String` keys, so the records lose a
  `Vec<u8>` clone per row.
* The runtime's `KeyInput` stays broad for ergonomics, but invalid UTF-8 is a typed error.
