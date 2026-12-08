# Method parity matrix

**Version:** `0.4.0` (inventory)
**Date:** 2026-12-07
**Relates to:** [Roadmap to adoption](plan/ADOPTION-ROADMAP.md) (Phase 3 / G3), [ADR-0002](decisions/0002-engine-source.md), [ADR-0003](decisions/0003-value-representation.md), [ADR-0005](decisions/0005-async-get.md)

Tracks every distinct wasm method `packages/core/src/cache.ts` and `wasm.ts` call against its
flat-ABI lowering in this crate. A drop-in engine must cover the whole surface, not just
`get`/`set` — this file makes that surface visible before the 0.4.0 work is estimated.

## Inventory source

| Field | Value |
|---|---|
| Monorepo checkout | `../blaze-cache`, `v0.5.0-beta.3` (tag `3c73849`) |
| Binding surface | `crates/blaze-cache-wasm/src/lib.rs` — 56 exported entry points |
| Consumer | `packages/core/src/cache.ts` (48 distinct `#wasm.*` methods) + `wasm.ts` (init helpers) |
| Used by the consumer | **53 of 56** |
| Exported but unused | `dropTracking`, `indexesEnabled`, `tagIds` — no row, out of scope until a consumer calls them |
| Lowering names | Proposed, following the 0.2.0 convention (`__blaze_cache_*`, arena pointers in, out-buffers for results) |

## Legend

**Status** — `shipped`: the flat export exists in this crate (0.2.0/0.3.0); `planned`: to add in
0.4.0; `blocked`: needs a decision before it can be lowered (see Q6); `TS-only`: lowered entirely
in the TypeScript runtime, no wasm export; `n/a`: no lowering needed; `out of scope`: the
consumer never calls it.

**Test source** — `R`: `tests/abi.rs` (external-consumer Rust tests); `J`: `js/harness.mjs` +
`js/test/**/*.test.mjs`; `B`: Playwright browser matrix (Chromium/Firefox/WebKit, added in 0.4.0);
`M`: monorepo `packages/core/test/*` through the Phase 4 adapter (behavioural oracle);
`P`: parity checker (`check-parity` script, generated-checked where possible).

All `Cache.*` schema entries below the 0.2.0 subset are 0.4.0 extensions of
[`blaze-v2.loom`](decisions/blaze-v2.loom). `ABI_VERSION` stays `1` while only new exports are
added; it becomes `2` if any shipped signature changes (roadmap Phase 3, task 3).

## Module / init (`wasm.ts`)

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `new(capacity)` | `__blaze_cache_open` | `Cache.open` | R, J | shipped |
| `free()` | `__blaze_cache_close` | `Cache.close` | R, J | shipped |
| `wasmMemory()` | built-in `memory` export | module export | J | n/a (memory is always exported) |
| `ensureScratch(len)` | `__blaze_scratch_reserve` | infrastructure export | R, J | shipped |
| `ensureTagScratch(len)` | `__blaze_tag_scratch_reserve` | infrastructure export | R, J | shipped |
| `setPanicHook()` | none — no JS glue to forward to; release is `panic = "abort"` | n/a | n/a | n/a |

## Core get/set/delete/has/peek/ttl/touch

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `get(key)` | `__blaze_cache_get_sync` + TS orchestration for async `get` (ADR-0005) | `Cache.get_sync`, `Cache.get` | R, J | shipped (sync half) |
| `peek(key)` | `__blaze_cache_peek` | `Cache.peek` | R, J | shipped |
| `ttl(key)` | `__blaze_cache_ttl` | `Cache.ttl` | R, J | shipped |
| `touch(key, ttl?)` | `__blaze_cache_touch` | `Cache.touch` | R, J | shipped |
| `has(key)` | `__blaze_cache_has` | `Cache.has` | R, J | shipped |
| `delete(key)` | `__blaze_cache_delete` | `Cache.delete` | R, J | shipped |
| `set(key, value, ttl?, tags)` | `__blaze_cache_set` | `Cache.set` | R, J | shipped |

## Batch

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `getMany(keys)` | `__blaze_cache_get_many` | `Cache.get_many` | R, J | shipped |
| `setMany(keys, values, ttl?, tags, offsets)` | `__blaze_cache_set_many` | `Cache.set_many` | R, J | shipped |
| `hasMany(keys)` | `__blaze_cache_has_many` | `Cache.has_many` | R, J | shipped |
| `deleteMany(keys)` | `__blaze_cache_delete_many` | `Cache.delete_many` | R, J | shipped |

## Raw key/tag scratch paths

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `getRaw(ptr, len)` | `__blaze_cache_get_raw` | infrastructure export | R, J | shipped |
| `setRaw(ptr, len, value, ttl?)` | `__blaze_cache_set_raw` | infrastructure export | R, J | shipped |
| `setRawWithOneTag(...)` | `__blaze_cache_set_raw_one_tag` | infrastructure export | R, J | shipped |
| `setRawWithTags(...)` | `__blaze_cache_set_raw_tags` | infrastructure export | R, J | shipped |
| `setManyRaw(...)` | `__blaze_cache_set_many` (runtime alias) | `Cache.set_many` | J | n/a — the batch record already carries pre-encoded keys; no separate export |
| `deleteRaw(ptr, len)` | `__blaze_cache_delete_raw` | infrastructure export | R, J | shipped |

## Ids

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `enableIds()` | `__blaze_cache_enable_ids` | `Cache.enable_ids` | R, J | shipped |
| `setMeta(key, ttl?, tags)` | `__blaze_cache_set_meta` | `Cache.set_meta` | R, J | shipped |
| `setManyMeta(...)` | `__blaze_cache_set_many_meta` | `Cache.set_many_meta` | R, J | shipped |
| `getById(id)` | `__blaze_cache_get_by_id` | `Cache.get_by_id` | R, J | shipped |
| `peekById(id)` | `__blaze_cache_peek_by_id` | `Cache.peek_by_id` | R, J | shipped |
| `hasById(id)` | `__blaze_cache_has_by_id` | `Cache.has_by_id` | R, J | shipped |
| `recordMiss()` | `__blaze_cache_record_miss` | `Cache.record_miss` | R, J | shipped |
| `entryMeta(key)` | `__blaze_cache_entry_meta` | `Cache.entry_meta` | R, J | shipped |
| `entriesMeta()` | `__blaze_cache_entries_meta` | `Cache.entries_meta` | R, J | shipped |

## Tags and enumeration

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `entry(key)` | `__blaze_cache_entry` | `Cache.entry` | R, J | shipped |
| `tagsOf(key)` | `__blaze_cache_tags_of` | `Cache.tags_of` | R, J | shipped |
| `hasTag(key, tag)` | `__blaze_cache_has_tag` | `Cache.has_tag` | R, J | shipped |
| `keys()` | `__blaze_cache_keys` | `Cache.keys` | R, J | shipped |
| `keysWithTag(tag)` | `__blaze_cache_keys_with_tag` | `Cache.keys_with_tag` | R, J | shipped |
| `entries()` | `__blaze_cache_entries` | `Cache.entries` | R, J | shipped |
| `invalidateTags(tags)` | `__blaze_cache_invalidate_tags` | `Cache.invalidate_tags` | R, J | shipped |

## Bytes

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `bytesReserve(len)` | `__blaze_arena_alloc` | `Scratch.alloc` | R, J | shipped |
| `setBytes(key, ptr, len, ttl?, tags)` | `__blaze_cache_set` (kind 1) | `Cache.set` (Bytes) | R, J | shipped |
| `getBytes(key)` | `__blaze_cache_get_sync` (Bytes path) | `Cache.get_sync` | R, J, B | shipped |
| `getBytesCopy(key)` | `BlazeBytesView.slice()` (TS) | n/a (TS copy) | J | shipped |
| `wasmMemory()` | built-in `memory` export | module export | J | n/a (memory is always exported) |

`getBytes` returns coordinates of the engine-owned stored value (a zero-copy view);
`getBytesCopy` returns an owned copy. Our `get_sync` copies out through a host out-buffer, so
0.4.0 must decide whether to expose a generation-guarded view or make `getBytes` a copy-out
alias. The rows stay red until the monorepo adapter semantics match either way.

## Indexes / query

**Blocked (Q6):** the engine's query index exists only for `Cache<String, V>`
(`impl<V> Cache<String, V> { enable_indexes, query_keys, query_count }`), while this crate stores
byte keys. Either keys become UTF-8 `String` (an ABI v2 decision) or query is served by a
documented scan shim. Nothing in this group is lowered until that ADR lands.

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `enableIndexes()` | `__blaze_cache_enable_indexes` | `Cache.enable_indexes` | R, J | blocked |
| `queryKeys(prefix, any, all, none, ttlMin, ttlMax, keys, limit, cursor, withTotal)` | `__blaze_cache_query_keys` | `Cache.query_keys` | R, J, M | blocked |
| `queryCount(prefix, any, all, none, ttlMin, ttlMax, keys)` | `__blaze_cache_query_count` | `Cache.query_count` | R, J, M | blocked |

The filter crosses as one arena-encoded record (nullable fields included); pages return rows +
`nextCursor` + optional `total` through an out-buffer protocol. `entryMeta`/`entriesMeta` rows are
under Ids.

## Events

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `setDropTracking(enabled)` | `__blaze_cache_set_drop_tracking` | `Cache.set_drop_tracking` | R, J | shipped |
| `drainDrops()` | `__blaze_cache_drain_drops` | `Cache.drain_drops` | R, J | shipped |

## Stats

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `stats()` | `__blaze_cache_stats` | `Cache.stats` | R, J | shipped; field parity TBD |
| `resetStats()` | `__blaze_cache_reset_stats` | `Cache.reset_stats` | R, J | shipped |
| `size()` | `__blaze_cache_size` | `Cache.size` | R, J | shipped |
| `capacity()` | `__blaze_cache_capacity` | `Cache.capacity` | R, J | shipped |

The monorepo computes `hitRate` in TS from the engine counters; the 7-field `Stats` in
`blaze-v2.loom` is the engine's own shape. The adapter derives the rest, and 0.4.0 must assert
no field in the monorepo's public `CacheStats` is lost.

## Lifecycle

| Method | Flat-ABI lowering | Schema entry | Test source | Status |
|---|---|---|---|---|
| `clear()` | `__blaze_cache_clear` | `Cache.clear` | R, J | shipped |
| `prune()` | `__blaze_cache_prune` | `Cache.prune` | R, J | shipped |

## Progress

| Group | Rows | Shipped | Planned |
|---|---|---|---|
| Module / init | 6 | 4 (+2 n/a) | 0 |
| Core | 7 | 7 | 0 |
| Batch | 4 | 4 | 0 |
| Raw scratch | 6 | 5 (+1 n/a) | 0 |
| Ids | 9 | 9 | 0 |
| Tags / enumeration | 7 | 7 | 0 |
| Bytes | 5 | 4 (+1 n/a) | 0 |
| Indexes / query | 3 | 0 | 3 (blocked) |
| Events | 2 | 2 | 0 |
| Stats | 4 | 4 | 0 |
| Lifecycle | 2 | 2 | 0 |
| **Total** | **55** | **48** | **3** |

## Open design questions for the 0.4.0 plan

1. **Multi-result encoding.** `keys()`, `tagsOf()`, `entries()`, `drainDrops()` and query pages
   return variable-length lists of strings/records. One length-prefixed arena record with an
   out-buffer (probe → allocate → retry), or a per-call scratch region?
2. **Value views.** `getBytes` zero-copy vs copy-out (see Bytes above); generation checks on
   every returned view.
3. **Id map semantics.** `enableIds` turns on a second index in the engine; the flat ABI must
   document when ids are stable and what `recordMiss`/`getById` do to SIEVE state.
4. **Drop events.** `drainDrops` payload shape and whether tracking is on by default (the
   monorepo turns it on only when the event bus wants drops).
5. **Query filter record.** Field order, nullability and cursor encoding must be pinned in the
   schema before any lowering lands.
6. **Key type for query parity.** The engine's query index is `impl<V> Cache<String, V>` only,
   while this crate stores byte keys. Options: keys become UTF-8 `String` at the ABI (a
   breaking semantic change → `ABI_VERSION = 2`), or query is served by a documented O(n) scan
   shim over `entries()`. Needs an ADR before the query group can move.
