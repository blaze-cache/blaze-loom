//! Cache ids, slots and generations — the registry the flat exports operate on.
//!
//! Locking lives in [`crate::abi`]: an export runs its whole body inside one
//! [`with_registry`] call, outermost, then touches the arena in short non-nested sections.
//! Every method here takes `&mut Registry` (or `&Registry`) explicitly, so nothing in this
//! module can re-enter a borrow — no reentrancy panics are possible by construction.
//!
//! # Id semantics (the plan's error table, made precise)
//!
//! * ids are monotonic from `1`; `0` is never issued;
//! * an id with **no slot** was never issued → every op returns [`ErrorCode::BadArg`] (the
//!   plan's "bad id");
//! * a slot whose cache was **taken by `close`** is a tombstone → every op returns
//!   [`ErrorCode::Closed`], while `generation` still reports its post-close value;
//! * a slot with a live cache proceeds normally.

use std::cell::RefCell;
use std::collections::HashMap;
use std::time::Duration;

use crate::abi::ErrorCode;
use crate::engine::{Cache, CacheStats, DropReason, EntryOptions, QueryError, QueryFilter};

/// What `set` stores and `get_sync` returns: a host-owned handle, or bytes wasm owns.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StoredValue {
    /// Kind `0` — an opaque `u32` the host keeps in its own `Map` (ADR-0003). Wasm never
    /// dereferences it.
    Ref(u32),
    /// Kind `1` — bytes wasm owns: a copy of the arena region handed to `set`.
    Bytes(Vec<u8>),
}

/// The engine cache behind one id: UTF-8 string keys (ADR-0009), [`StoredValue`] values.
pub(crate) type SlotCache = Cache<String, StoredValue>;

/// Owned metadata for one entry (ADR-0008): the flat ABI never hands out engine borrows.
pub(crate) struct MetaSnapshot {
    pub(crate) key: String,
    pub(crate) id: u32,
    /// Remaining TTL in milliseconds; `None` = no deadline.
    pub(crate) ttl_ms: Option<u64>,
    pub(crate) tags: Vec<String>,
}

/// Owned full entry: metadata plus the stored value.
pub(crate) struct EntrySnapshot {
    pub(crate) meta: MetaSnapshot,
    pub(crate) value: StoredValue,
}

/// One query row, owned (the flat ABI never hands out engine borrows).
pub(crate) struct QueryRowSnapshot {
    pub(crate) key: String,
    /// Remaining TTL in milliseconds, or `None` for a permanent entry.
    pub(crate) ttl_ms: Option<f64>,
    pub(crate) tags: Vec<String>,
}

/// One query page, owned.
pub(crate) struct QueryPage {
    pub(crate) rows: Vec<QueryRowSnapshot>,
    pub(crate) next_cursor: Option<String>,
    pub(crate) total: Option<u64>,
}

/// One engine-initiated drop, owned.
#[derive(Clone)]
pub(crate) struct DropSnapshot {
    pub(crate) id: u32,
    /// `0` = evicted, `1` = expired (the engine's [`DropReason`]).
    pub(crate) reason: u32,
    pub(crate) key: String,
    pub(crate) value: StoredValue,
}

/// Remaining TTL as whole milliseconds (`u64::MAX` only for absurd durations).
fn ttl_ms(ttl: Option<Duration>) -> Option<u64> {
    ttl.map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
}

/// One id: a live cache, or a `close` tombstone.
pub(crate) struct CacheSlot {
    /// `None` after `close`. The tombstone keeps both promises the plan makes — the id is
    /// consumed (every op fails) and its generation stays observable (the bump `close`
    /// performed can still be read back). Dropping tombstones is 0.3.0 housekeeping; the
    /// leak is bounded by the number of ids a host ever opens.
    pub(crate) cache: Option<SlotCache>,
    /// Starts at `1` so `generation(id) == 0` unambiguously means "never issued" — a fresh
    /// cache and an unknown id are then distinguishable with a single call.
    pub(crate) generation: u64,
}

/// All open ids plus their tombstones.
pub(crate) struct Registry {
    next_id: u32,
    slots: HashMap<u32, CacheSlot>,
    /// Drops drained during a probe, kept until the host reads them (a probe must not lose
    /// them and a retry must return the same list).
    pending_drops: Option<(u32, Vec<DropSnapshot>)>,
    /// Keys removed by a `prune` probe, same rule.
    pending_prune: Option<(u32, Vec<String>)>,
}

thread_local! {
    /// This thread's registry (`None` until the first `open`).
    ///
    /// `thread_local` + `RefCell` rather than a `static Mutex`: the engine's `Cache` holds a
    /// `Box<dyn QueryIndex<K>>`, which is not `Send`, so it cannot live behind a static
    /// mutex. Upstream's own wasm binding stores its globals the same way, and on `wasm32`
    /// (no threads) a thread-local is exactly "one registry per instance". `const`-init
    /// keeps the lazy-init machinery — and any import — out of the module; `RefCell` has no
    /// poisoning to recover from.
    static REGISTRY: RefCell<Option<Registry>> = const { RefCell::new(None) };
}

/// Run `f` against this thread's registry, creating it on first use.
///
/// The `RefCell` borrow lives only inside `f`, so `f`'s result must be **owned** — a
/// borrow of registry data cannot escape (the compiler enforces it). Exports therefore run
/// their whole engine-plus-arena-write body inside this one call: that is the `REGISTRY` →
/// `ARENA` nesting `abi.rs` documents, and it is panic-free because no path borrows `ARENA`
/// first and then asks for `REGISTRY`.
pub(crate) fn with_registry<R>(f: impl FnOnce(&mut Registry) -> R) -> R {
    REGISTRY.with(|cell| {
        let mut borrowed = cell.borrow_mut();
        f(borrowed.get_or_insert_with(Registry::new))
    })
}

impl Registry {
    fn new() -> Self {
        Self {
            next_id: 1,
            slots: HashMap::new(),
            pending_drops: None,
            pending_prune: None,
        }
    }

    /// Open a new cache with `capacity` entries (already clamped to ≥1 by the caller's
    /// config parsing; the engine clamps again).
    ///
    /// `Err` means the `u32` id space is exhausted (or would cross `i32::MAX`, past which an
    /// `i32` return could not distinguish an id from a negated error code) — an unreachable
    /// `OOM`, but a real one: no panic, no wrap-around id reuse.
    pub(crate) fn open(&mut self, capacity: u32) -> Result<u32, ErrorCode> {
        let id = self.next_id;
        if id > i32::MAX as u32 {
            return Err(ErrorCode::Oom);
        }
        self.next_id = id.checked_add(1).ok_or(ErrorCode::Oom)?;
        let cache = Cache::new(if capacity == 0 { 1 } else { capacity as usize });
        self.slots.insert(
            id,
            CacheSlot {
                cache: Some(cache),
                generation: 1,
            },
        );
        Ok(id)
    }

    /// A slot with a **live** cache — else the plan-mandated code for this id.
    fn live_slot_mut(&mut self, id: u32) -> Result<&mut CacheSlot, ErrorCode> {
        let slot = self.slots.get_mut(&id).ok_or(ErrorCode::BadArg)?;
        if slot.cache.is_none() {
            return Err(ErrorCode::Closed);
        }
        Ok(slot)
    }

    /// A slot with a **live** cache (shared) — else the plan-mandated code for this id.
    fn live_slot(&self, id: u32) -> Result<&CacheSlot, ErrorCode> {
        let slot = self.slots.get(&id).ok_or(ErrorCode::BadArg)?;
        if slot.cache.is_none() {
            return Err(ErrorCode::Closed);
        }
        Ok(slot)
    }

    /// Validate that `id` is live without touching the cache. Batch exports call this first:
    /// an empty key list must still report a bad or closed id exactly like the single-key
    /// exports do.
    pub(crate) fn check_live(&self, id: u32) -> Result<(), ErrorCode> {
        self.live_slot(id).map(|_| ())
    }

    /// Generation for an id: `0` when it was never issued, otherwise the slot's counter (a
    /// tombstone reports its post-`close` value, so a close is observable).
    pub(crate) fn generation(&self, id: u32) -> u64 {
        self.slots.get(&id).map_or(0, |slot| slot.generation)
    }

    /// Consume an id: drop the cache, keep the tombstone, bump the generation.
    pub(crate) fn close(&mut self, id: u32) -> Result<(), ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.take().ok_or(ErrorCode::Closed)?;
        drop(cache);
        slot.generation = slot.generation.saturating_add(1);
        Ok(())
    }

    /// `get_sync`'s lookup. The returned borrow is tied to `&mut self` — i.e. to the
    /// caller's `REGISTRY` guard — so the export can write the value into the arena while
    /// still holding that guard (the arena is a different lock; order stays `REGISTRY` → `ARENA`).
    pub(crate) fn get(&mut self, id: u32, key: &str) -> Result<Option<&StoredValue>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.get(key))
    }

    /// Observation-only lookup: no hit counter, no SIEVE visit. Same borrow shape as
    /// [`get`](Self::get).
    pub(crate) fn peek(&mut self, id: u32, key: &str) -> Result<Option<&StoredValue>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.peek(key))
    }

    /// Remaining TTL for `key`: outer `None` = absent or expired, inner `None` = no deadline.
    /// Reads metadata only; stats and SIEVE are untouched.
    pub(crate) fn ttl(
        &mut self,
        id: u32,
        key: &str,
    ) -> Result<Option<Option<Duration>>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.ttl(key))
    }

    /// Renew (`Some(ms)`), clear (`Some(0)`) or leave (`None`) `key`'s deadline and mark it
    /// visited. `Ok(false)` when the key is absent or expired.
    ///
    /// The generation does **not** advance: the stored value bytes do not move, so a live
    /// view stays valid (the same reasoning that keeps `get` from bumping it).
    pub(crate) fn touch(
        &mut self,
        id: u32,
        key: &str,
        ttl: Option<Duration>,
    ) -> Result<bool, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.touch(key, ttl))
    }

    /// Pure presence probe (`contains_key`): no stats, no expiry mutation.
    pub(crate) fn has(&mut self, id: u32, key: &str) -> Result<bool, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.contains_key(key))
    }

    /// Upsert. Succeeds for any live id (a missing key is created), bumps the generation,
    /// and lets the engine count the overwrite as an invalidation.
    pub(crate) fn set(
        &mut self,
        id: u32,
        key: &str,
        value: StoredValue,
        ttl_ms: u64,
        tags: Vec<String>,
    ) -> Result<(), ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        let mut options = EntryOptions::new();
        if ttl_ms > 0 {
            options = options.ttl(Duration::from_millis(ttl_ms));
        }
        if !tags.is_empty() {
            options = options.tags(tags);
        }
        cache.insert_borrowed(key, value, options);
        slot.generation = slot.generation.saturating_add(1);
        Ok(())
    }

    /// Remove one key. `Ok(true)` when it existed (generation bumps); `Ok(false)` on a miss
    /// (no bump — nothing mutated).
    pub(crate) fn delete(&mut self, id: u32, key: &str) -> Result<bool, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        let removed = cache.remove(key).is_some();
        if removed {
            slot.generation = slot.generation.saturating_add(1);
        }
        Ok(removed)
    }

    /// The engine's 7-field stats snapshot for a live id.
    pub(crate) fn stats(&self, id: u32) -> Result<CacheStats, ErrorCode> {
        let slot = self.live_slot(id)?;
        let cache = slot.cache.as_ref().ok_or(ErrorCode::Closed)?;
        Ok(cache.stats())
    }

    // ── ids ──────────────────────────────────────────────────────────────────

    /// Turn on the stable-id index. By-id lookups only work afterwards; enabling on a
    /// populated cache backfills (the engine handles it).
    pub(crate) fn enable_ids(&mut self, id: u32) -> Result<(), ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        cache.enable_ids();
        Ok(())
    }

    /// Insert a metadata-only entry (the host owns the value in `Map<id, V>`) and return the
    /// stable id. Bumps the generation like [`set`](Self::set).
    pub(crate) fn set_meta(
        &mut self,
        id: u32,
        key: &str,
        ttl_ms: u64,
        tags: Vec<String>,
    ) -> Result<u32, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        let mut options = EntryOptions::new();
        if ttl_ms > 0 {
            options = options.ttl(Duration::from_millis(ttl_ms));
        }
        if !tags.is_empty() {
            options = options.tags(tags);
        }
        // Handle 0 is a placeholder: the host's `RefStore` hands out ids from 1 and never
        // reads a meta-only value.
        let (_, entry_id) = cache.insert_borrowed_id(key, StoredValue::Ref(0), options);
        slot.generation = slot.generation.saturating_add(1);
        Ok(entry_id)
    }

    /// Hit/SIEVE-touching lookup by stable id.
    pub(crate) fn get_by_id(&mut self, id: u32, entry_id: u32) -> Result<bool, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.get_by_id(entry_id))
    }

    /// Observation-only presence by id (no stats, no SIEVE).
    pub(crate) fn peek_by_id(&mut self, id: u32, entry_id: u32) -> Result<bool, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.peek_by_id(entry_id))
    }

    /// Existence by id (no stats, no SIEVE).
    pub(crate) fn has_by_id(&mut self, id: u32, entry_id: u32) -> Result<bool, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.has_by_id(entry_id))
    }

    /// Count one host-side miss (the value map resolved it without a wasm lookup).
    pub(crate) fn record_miss(&mut self, id: u32) -> Result<(), ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        cache.record_miss();
        Ok(())
    }

    // ── metadata / tags / enumeration (no stats, no SIEVE) ────────────────────

    /// Metadata for one key.
    pub(crate) fn entry_meta(
        &mut self,
        id: u32,
        key: &str,
    ) -> Result<Option<MetaSnapshot>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.entry(key).map(|view| MetaSnapshot {
            key: view.key.clone(),
            id: view.id,
            ttl_ms: ttl_ms(view.meta.ttl_remaining),
            tags: view.meta.tags.clone(),
        }))
    }

    /// Metadata for every live entry.
    pub(crate) fn entries_meta(&mut self, id: u32) -> Result<Vec<MetaSnapshot>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache
            .entries()
            .into_iter()
            .map(|view| MetaSnapshot {
                key: view.key.clone(),
                id: view.id,
                ttl_ms: ttl_ms(view.meta.ttl_remaining),
                tags: view.meta.tags.clone(),
            })
            .collect())
    }

    /// Full entry (metadata + value) for one key.
    pub(crate) fn entry(&mut self, id: u32, key: &str) -> Result<Option<EntrySnapshot>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.entry(key).map(|view| EntrySnapshot {
            meta: MetaSnapshot {
                key: view.key.clone(),
                id: view.id,
                ttl_ms: ttl_ms(view.meta.ttl_remaining),
                tags: view.meta.tags.clone(),
            },
            value: view.value.clone(),
        }))
    }

    /// Full entry for every live entry.
    pub(crate) fn entries(&mut self, id: u32) -> Result<Vec<EntrySnapshot>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache
            .entries()
            .into_iter()
            .map(|view| EntrySnapshot {
                meta: MetaSnapshot {
                    key: view.key.clone(),
                    id: view.id,
                    ttl_ms: ttl_ms(view.meta.ttl_remaining),
                    tags: view.meta.tags.clone(),
                },
                value: view.value.clone(),
            })
            .collect())
    }

    /// Tags of one key; empty when the key is unknown (the monorepo's `tagsOf` shape).
    pub(crate) fn tags_of(&mut self, id: u32, key: &str) -> Result<Vec<String>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache
            .entry(key)
            .map(|view| view.meta.tags.clone())
            .unwrap_or_default())
    }

    /// Whether `key` carries `tag`.
    pub(crate) fn has_tag(&mut self, id: u32, key: &str, tag: &str) -> Result<bool, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.has_tag(key, tag))
    }

    /// Every live key.
    pub(crate) fn keys(&mut self, id: u32) -> Result<Vec<String>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.keys().cloned().collect())
    }

    /// Every live key carrying `tag`.
    pub(crate) fn keys_with_tag(&mut self, id: u32, tag: &str) -> Result<Vec<String>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(cache.keys_with_tag(tag).into_iter().cloned().collect())
    }

    /// Remove every entry carrying any of `tags`; returns the removed keys and bumps the
    /// generation when anything was removed.
    pub(crate) fn invalidate_tags(
        &mut self,
        id: u32,
        tags: &[String],
    ) -> Result<Vec<String>, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        let removed = cache.invalidate_tags(tags.iter().map(String::as_str));
        if !removed.is_empty() {
            slot.generation = slot.generation.saturating_add(1);
        }
        Ok(removed)
    }

    /// Byte length of the record [`invalidate_tags`](Self::invalidate_tags) would write,
    /// computed **without removing anything** — the out-buffer probe must not mutate.
    pub(crate) fn invalidation_len(&mut self, id: u32, tags: &[String]) -> Result<u32, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        let mut keys: Vec<&str> = Vec::new();
        for tag in tags {
            keys.extend(cache.keys_with_tag(tag).into_iter().map(String::as_str));
        }
        keys.sort_unstable();
        keys.dedup();
        let payload: usize = keys.iter().map(|key| key.len()).sum();
        let len = 4 + 4 * (keys.len() + 1) + payload;
        Ok(u32::try_from(len).unwrap_or(u32::MAX))
    }

    // ── indexes / query ──────────────────────────────────────────────────────

    /// Turn on the query indexes (query without them is `INDEXES_DISABLED`).
    pub(crate) fn enable_indexes(&mut self, id: u32) -> Result<(), ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        cache.enable_indexes();
        Ok(())
    }

    /// One bounded metadata query page.
    pub(crate) fn query_keys(
        &mut self,
        id: u32,
        filter: &QueryFilter<'_>,
    ) -> Result<QueryPage, ErrorCode> {
        let slot = self.live_slot(id)?;
        let cache = slot.cache.as_ref().ok_or(ErrorCode::Closed)?;
        let result = cache.query_keys(filter).map_err(query_error)?;
        Ok(QueryPage {
            rows: result
                .rows
                .into_iter()
                .map(|row| QueryRowSnapshot {
                    key: row.key,
                    ttl_ms: row.ttl_ms,
                    tags: row.tags,
                })
                .collect(),
            next_cursor: result.next_cursor,
            total: filter.with_total.then_some(result.total as u64),
        })
    }

    /// Number of matches, ignoring paging.
    pub(crate) fn query_count(
        &mut self,
        id: u32,
        filter: &QueryFilter<'_>,
    ) -> Result<u32, ErrorCode> {
        let slot = self.live_slot(id)?;
        let cache = slot.cache.as_ref().ok_or(ErrorCode::Closed)?;
        let count = cache.query_count(filter).map_err(query_error)?;
        Ok(u32::try_from(count).unwrap_or(u32::MAX))
    }

    // ── drop log / lifecycle ─────────────────────────────────────────────────

    /// Toggle drop tracking (off by default; disabling clears pending drops).
    pub(crate) fn set_drop_tracking(&mut self, id: u32, enabled: bool) -> Result<(), ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        cache.set_drop_tracking(enabled);
        Ok(())
    }

    /// Drops since the last read, drained once and kept until the host consumes them:
    /// a probe must not lose them and a retry must return the same list.
    pub(crate) fn drain_drops(&mut self, id: u32) -> Result<Vec<DropSnapshot>, ErrorCode> {
        if let Some((pending_id, drops)) = &self.pending_drops {
            if *pending_id == id {
                return Ok(drops.clone());
            }
        }
        let drops = {
            let slot = self.live_slot_mut(id)?;
            let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
            cache.drain_drops()
        };
        let snapshot: Vec<DropSnapshot> = drops
            .into_iter()
            .map(|dropped| DropSnapshot {
                id: dropped.id,
                reason: match dropped.reason {
                    DropReason::Evicted => 0,
                    DropReason::Expired => 1,
                },
                key: dropped.key,
                value: dropped.value,
            })
            .collect();
        self.pending_drops = Some((id, snapshot.clone()));
        Ok(snapshot)
    }

    /// Forget the pending drop list once the host has read it.
    pub(crate) fn take_pending_drops(&mut self, id: u32) {
        if matches!(&self.pending_drops, Some((pending_id, _)) if *pending_id == id) {
            self.pending_drops = None;
        }
    }

    /// Remove expired entries; the removed keys are kept until the host reads them (same
    /// probe rule as [`drain_drops`](Self::drain_drops)).
    pub(crate) fn prune(&mut self, id: u32) -> Result<Vec<String>, ErrorCode> {
        if let Some((pending_id, keys)) = &self.pending_prune {
            if *pending_id == id {
                return Ok(keys.clone());
            }
        }
        let removed = {
            let slot = self.live_slot_mut(id)?;
            let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
            cache.prune()
        };
        // Removal mutates the cache; bump like `delete`.
        if !removed.is_empty() {
            if let Some(slot) = self.slots.get_mut(&id) {
                slot.generation = slot.generation.saturating_add(1);
            }
        }
        self.pending_prune = Some((id, removed.clone()));
        Ok(removed)
    }

    /// Forget the pending prune list once the host has read it.
    pub(crate) fn take_pending_prune(&mut self, id: u32) {
        if matches!(&self.pending_prune, Some((pending_id, _)) if *pending_id == id) {
            self.pending_prune = None;
        }
    }

    // ── stats / lifecycle ────────────────────────────────────────────────────

    /// Zero the cumulative counters (stored entries are untouched).
    pub(crate) fn reset_stats(&mut self, id: u32) -> Result<(), ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        cache.reset_stats();
        Ok(())
    }

    /// Live entry count.
    pub(crate) fn size(&mut self, id: u32) -> Result<u32, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(u32::try_from(cache.len()).unwrap_or(u32::MAX))
    }

    /// Configured entry capacity.
    pub(crate) fn capacity(&mut self, id: u32) -> Result<u32, ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        Ok(u32::try_from(cache.capacity()).unwrap_or(u32::MAX))
    }

    /// Remove every entry (the generation bumps).
    pub(crate) fn clear(&mut self, id: u32) -> Result<(), ErrorCode> {
        let slot = self.live_slot_mut(id)?;
        let cache = slot.cache.as_mut().ok_or(ErrorCode::Closed)?;
        cache.clear();
        slot.generation = slot.generation.saturating_add(1);
        Ok(())
    }
}

/// Map an engine query failure onto the flat error enum.
fn query_error(error: QueryError) -> ErrorCode {
    match error {
        QueryError::IndexesDisabled => ErrorCode::IndexesDisabled,
        QueryError::InvalidLimit => ErrorCode::BadArg,
    }
}
