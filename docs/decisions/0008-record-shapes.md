# ADR-0008: Record shapes for ids, drop events and queries (0.4.0 Q3–Q5)

**Status:** accepted for 0.4.0
**Date:** 2026-12-07
**Deciders:** blaze-cache maintainers
**Relates to:** [v0.4.0 plan](../plan/0.4.0.md), [parity matrix](../parity.md), [ADR-0003](0003-value-representation.md) (Ref handles), [ADR-0007](0007-result-and-view-encoding.md) (result encoding), [`blaze-v2.loom`](blaze-v2.loom)

## Context

The engine already defines the shapes; the flat ABI must pin how they cross. From the vendored
snapshot (`src/engine/`, byte-faithful upstream):

* `EntryMeta { ttl_remaining: Option<Duration>, tags: Vec<String> }` and
  `EntryView { key, value, id, meta }` — `cache.rs:32`, `cache.rs:41`.
* `Dropped { key, value, id, reason }` with `DropReason { Evicted, Expired }` —
  `cache.rs:53`, `cache.rs:66`.
* `QueryFilter`, `QueryRow { key, ttl_ms: Option<f64>, tags }` and
  `QueryKeysResult { rows, next_cursor, total }` — `query.rs:40–68`.
* Drop tracking is **off by default** (`cache.rs:204`, asserted by `cache/tests.rs:608`).
* `get_by_id` takes `&mut self` (it can touch SIEVE), `peek_by_id`/`has_by_id` take `&self`,
  and `record_miss` only counts — `cache.rs:376–439`.

Three record families need a fixed layout before M4/M5: id/meta records, drop events, and the
query filter + page.

## Decision

### A. Ids and metadata (Q3)

* Ids are **opt-in**: `enable_ids` is called once before the first write (`storage: 'js'` in the
  monorepo). Without it there is no id index and no per-insert cost.
* An id is a `u32` assigned monotonically per cache on insert. An overwrite **keeps** the id so
  JS can replace the value in place. Ids are released on drop, `delete`, `invalidateTags`,
  `prune` and `clear`; reuse is possible only after `u32` wrap, which is documented and not
  exercised by tests (the registry-level behaviour is).
* Access semantics are pinned:
  * `getById` — value access: counts a hit and marks the entry visited for SIEVE.
  * `peekById` — no stats, no SIEVE.
  * `hasById` — existence only, no stats, no SIEVE.
  * `recordMiss` — increments misses only; used when JS resolved a miss locally.
* `setMeta` returns `i32`: the id (always ≥ 1) on success, a negative `ErrorCode` on failure.
  `setManyMeta` returns one id per input row in a `[u32 count][u32 ids…]` record; a malformed
  batch is rejected whole (no partial inserts).
* **Meta record** (element of `entriesMeta`, result of `entryMeta`):

```
u32 id
u32 ttl_present        // 0 | 1
u64 ttl_ms             // meaningful only when ttl_present = 1
u32 tag_count
u32 key_len
key bytes
tag_count × [u32 len][UTF-8 bytes]
```

> **Amendment 2026-12-09:** the record carries `key` as well (the consumer derives
> `entriesMeta()` rows from it); the original draft omitted it.

`entryMeta` returns `MISS` for an absent/expired key; `entriesMeta` is a list record of Meta
elements (ADR-0007). An Entry record is the Meta record followed by
`[u32 kind][u32 value_len][value bytes]`.

### B. Drop events (Q4)

* Tracking is **off by default**; `setDropTracking(bool)` toggles it. Disabling clears anything
  recorded but not yet drained.
* `drainDrops` takes everything recorded since the last call and clears it. Explicit
  `delete`, `deleteMany`, `invalidateTags`, `prune` and `clear` never appear here — the host
  issued those and already knows the result. Only engine-initiated `Evicted`/`Expired` do.
* **Drop record** (element of the `drainDrops` list record):

```
u32 id
u32 reason             // 0 = evicted, 1 = expired   (engine DropReason)
u32 kind               // 0 = Ref, 1 = Bytes        (ADR-0003)
u32 key_len
u32 value_len          // Ref: 4 (the handle); Bytes: payload length
key bytes              // key_len
value bytes            // Ref: 4-byte LE handle; Bytes: payload
```

The value is copied out exactly like a `get_sync` result: wasm never dereferences a JS object.

### C. Query filter and page (Q5)

**Filter record, version 1** (little-endian):

```
u32 version            // 1
u32 flags              // bit0 prefix, bit1 tags_any, bit2 tags_all, bit3 tags_none,
                       // bit4 ttl_min, bit5 ttl_max, bit6 keys, bit7 cursor, bit8 with_total
u32 limit
u32 reserved           // 0
f64 ttl_min
f64 ttl_max
```

Then sections in this **fixed order**, each present only when its flag is set:
`prefix` (Str), `tags_any` (StrList), `tags_all` (StrList), `tags_none` (StrList), `keys`
(StrList), `cursor` (Str).

* `Str = [u32 len][UTF-8 bytes]`; `StrList` is the list encoding of ADR-0007.

> **Amendment 2026-12-21:** every present section is length-prefixed on the wire
> (`[u32 len][section bytes]`); a `StrList` section's bytes are the ADR-0007 list record.
* Unknown flag bits, `version != 1`, `reserved != 0`, `limit == 0`, or trailing bytes →
  `BAD_ARG` (the engine's `InvalidLimit` maps here).
* Non-finite `ttl_min`/`ttl_max` mean "absent", matching the engine's `is_finite` filter.
* Indexes disabled → the new additive code `INDEXES_DISABLED = 6`, so the runtime can raise the
  same actionable error the monorepo throws today.

**Page record, version 1** (`queryKeys` result):

```
u32 version            // 1
u32 row_count
u32 total_present      // 0 | 1
u32 total              // meaningful only when total_present = 1
u32 next_cursor_len
u32 rows_len
rows bytes             // rows_len: list record of QueryRow
next_cursor bytes      // next_cursor_len: opaque UTF-8, never parsed by the host
```

**QueryRow:**

```
u32 key_len
key bytes
u32 ttl_present
f64 ttl_ms
u32 tag_count
tag_count × [u32 len][UTF-8 bytes]
```

`queryCount` returns a plain `u32` count (or an error), no record. Values are never part of a
query result; the host fetches them separately through `entry`/`get`, exactly as today.

### D. Additive error code

`INDEXES_DISABLED = 6` is appended to `ErrorCode`. Appending is additive: existing codes keep
their values, so `ABI_VERSION` stays `1` under ADR-0007.

## Consequences

* Every record carries a version and a fixed field order; golden byte vectors in Rust and JS pin
  them and fail the gate on drift.
* Id semantics are written once and tested per method, instead of being implied by the JS glue.
* Drop records carry both the handle and byte values without cloning JS objects into wasm.
* Query stays metadata-only, so its record is small and its perf budget is about scanning, not
  serialising values.
* The monorepo adapter in 0.5.0 has a concrete contract to implement, including the
  `INDEXES_DISABLED` message.
