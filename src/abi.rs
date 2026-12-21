//! The flat raw ABI — every `#[no_mangle]` export of this crate, and the error enum they
//! share. This module is the crate's entire boundary: nothing else reaches across it.
//!
//! # The `unsafe_code` exception
//!
//! The crate is `#![deny(unsafe_code)]`. The **only** thing allowed here is the
//! `#[no_mangle]` attribute itself — a symbol-collision hazard Rust classifies as unsafe —
//! one per export, each marked `#[allow(unsafe_code)]`. No `unsafe` block or call appears
//! anywhere in this file or in the engine behind it: every host `(ptr, len)` is validated
//! against [`crate::arena`] in safe Rust before a byte is read or written, and a bad pointer
//! degrades to [`ErrorCode::BadArg`] — never a trap, never a fabricated success.
//!
//! # Borrow order
//!
//! Both globals are thread-locals (`RefCell`), so "locking" means "borrowing", and no
//! borrow can ever deadlock — the only failure mode would be a double borrow, and the order
//! `REGISTRY` → `ARENA` (never the reverse) makes that impossible: every arena helper is
//! self-contained and never asks for the registry, while registry work may borrow the arena
//! from inside. An export reads its inputs with standalone arena borrows, then runs its
//! engine work under one [`cache::with_registry`] borrow — `get_sync` writes its outputs
//! inside that same borrow (the hot path must not clone a `Bytes` value just to move it
//! out), `stats` writes outside it. [`__blaze_arena_alloc`] and [`__blaze_generation`]
//! touch one global at most; [`__blaze_tick`] touches neither.
//!
//! # Epoch contract
//!
//! Every arena-touching export (`open`, `get_sync`, `peek`, `ttl`, `touch`, `set`, `has`,
//! `delete`, `get_many`, `has_many`, `delete_many`, `stats`) calls [`crate::arena::end_epoch`]
//! on the way in, arming the lazy reset that the next [`__blaze_arena_alloc`] consumes.
//! `close`, `generation` and `tick` do not touch the arena and do not arm it. The host's side
//! of the contract lives in [`crate::arena`]'s docs.

use std::time::Duration;

use crate::arena;
use crate::cache::{self, StoredValue};
use crate::clock;
use crate::engine::{CacheStats, QueryFilter};
use crate::record;
use crate::scratch;
use crate::ABI_VERSION;

/// The stable `i32` error enum from the plan (§ "Error codes"). Exports return the
/// **negated** code, so [`ErrorCode::Ok`] is `0` on the wire and every failure is negative.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum ErrorCode {
    /// Operation succeeded.
    Ok = 0,
    /// Key absent or expired.
    Miss = 1,
    /// Out-of-bounds pointer/length, malformed config or tags, unknown value kind — or an
    /// id that was **never issued** (the plan's "bad id"; ids are monotonic from `1`).
    BadArg = 2,
    /// Generation advanced or `memory.buffer` swapped since the view was taken. No 0.2.0
    /// export can produce it: the generation check is the 0.3.0 runtime's job.
    #[allow(dead_code)]
    StaleView = 3,
    /// The id **was** issued and has since been `close`d (a tombstone still holds its
    /// generation, which is why this is distinct from [`ErrorCode::BadArg`]).
    Closed = 4,
    /// Arena/id-space allocation failed. `__blaze_arena_alloc` reports the same condition as
    /// a `0` return instead, per its signature.
    Oom = 5,
    /// The query indexes were never enabled on this cache (`enable_indexes`).
    #[allow(dead_code)] // query group is blocked on the key-type decision
    IndexesDisabled = 6,
}

impl ErrorCode {
    /// The positive code (`Ok == 0`, `Miss == 1`, …) — what the plan's table lists.
    pub fn code(self) -> i32 {
        self as i32
    }

    /// What an export returns for this code: the negated value, with `Ok` staying `0`.
    pub fn as_return(self) -> i32 {
        -(self as i32)
    }
}

/// The plan's fixed stats layout: seven little-endian `u64` fields, in order
/// `hits, misses, evictions, expirations, invalidations, size, capacity` (`size` and
/// `capacity` are entry counts, widened from `usize`).
const STATS_LEN: usize = 56;

fn stats_bytes(stats: &CacheStats) -> [u8; STATS_LEN] {
    let fields: [u64; 7] = [
        stats.hits,
        stats.misses,
        stats.evictions,
        stats.expirations,
        stats.invalidations,
        stats.size as u64,
        stats.capacity as u64,
    ];
    let mut out = [0u8; STATS_LEN];
    for (field, chunk) in fields.iter().zip(out.chunks_exact_mut(8)) {
        chunk.copy_from_slice(&field.to_le_bytes());
    }
    out
}

/// The binding version. Still the first call the host makes; a mismatch throws in the host
/// before any other export is touched.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_abi_version() -> u32 {
    ABI_VERSION
}

/// Carve out `len` scratch bytes for the host to write into. `0` on failure (request larger
/// than what remains of the arena) — never a realloc, so every pointer ever returned stays
/// valid. Consumes a pending epoch reset rather than arming one: this call *is* the boundary
/// between operations.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_arena_alloc(len: u32) -> u32 {
    arena::alloc(len)
}

/// Reserve `len` bytes in the persistent key scratch and return their address (`0` on
/// failure or over the 1 MiB cap). Unlike the arena, the region survives operations; the
/// pointer is valid until the next reserve that grows it.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_scratch_reserve(len: u32) -> u32 {
    scratch::reserve_key(len)
}

/// Same as [`__blaze_scratch_reserve`] for the independent tag scratch.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_tag_scratch_reserve(len: u32) -> u32 {
    scratch::reserve_tag(len)
}

/// Open a cache from exactly 8 bytes of config: `capacity: u32` (clamped to ≥1), then
/// `eviction: u32` (`0` = Sieve, the only policy the pinned engine ships). Returns the id
/// (≥ 1) or `-code`.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_open(config_ptr: u32, config_len: u32) -> i32 {
    arena::end_epoch();
    let config = match arena::read(config_ptr, config_len) {
        Ok(config) => config,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if config.len() != 8 {
        return ErrorCode::BadArg.as_return();
    }
    let capacity = u32::from_le_bytes([config[0], config[1], config[2], config[3]]);
    let eviction = u32::from_le_bytes([config[4], config[5], config[6], config[7]]);
    if eviction != 0 {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| match registry.open(capacity) {
        Ok(id) => id as i32,
        Err(code) => code.as_return(),
    })
}

/// Shared wire body of [`__blaze_cache_get_sync`] and [`__blaze_cache_peek`]: validate the
/// out pointers, look the value up (`touch = true` marks the entry visited and counts a hit;
/// `false` is observation-only), then write it exactly as `get_sync` documents. One
/// implementation so the exports cannot drift.
fn read_value(
    id: u32,
    key: &str,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
    touch: bool,
) -> i32 {
    // Probe mode is `(0, 0)` — a zero-length region is always in bounds, so the check below
    // passes it for free; a non-zero `out_cap` at the null pointer is rejected like any
    // other out-of-bounds buffer.
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }

    // The engine lookup and the output writes share one `REGISTRY` borrow — the hot path
    // must not clone a `Bytes` value just to move it out of the registry first.
    cache::with_registry(|registry| {
        let hit = if touch {
            registry.get(id, key)
        } else {
            registry.peek(id, key)
        };
        let hit = match hit {
            Ok(hit) => hit,
            Err(code) => return code.as_return(),
        };
        let Some(value) = hit else {
            return ErrorCode::Miss.as_return();
        };

        let probe = out_ptr == 0 && out_cap == 0;
        let len = match value {
            StoredValue::Ref(handle) => {
                if !probe {
                    // The handle's 4 LE bytes are the whole value; the host's `Map` is
                    // authoritative for what they point at (ADR-0003).
                    if let Err(()) = arena::write_out(out_ptr, out_cap, &handle.to_le_bytes()) {
                        return ErrorCode::BadArg.as_return();
                    }
                }
                4
            }
            StoredValue::Bytes(bytes) => {
                if !probe {
                    if let Err(()) = arena::write_out(out_ptr, out_cap, bytes) {
                        return ErrorCode::BadArg.as_return();
                    }
                }
                bytes.len() as u32
            }
        };
        if let Err(()) = arena::write_u32(out_len_ptr, len) {
            return ErrorCode::BadArg.as_return();
        }
        ErrorCode::Ok.as_return()
    })
}

/// Look up `key`.
///
/// Returns `0` and writes the value to `out_ptr` (plus its byte length, little-endian `u32`,
/// to `out_len_ptr`) — or `-1` on a miss, writing nothing. `out_ptr == 0 && out_cap == 0` is
/// probe mode: only the length is written, so the host can size its buffer first.
///
/// Every pointer argument is validated **before** the lookup, so argument validity never
/// depends on cache state: a bad pointer is `BAD_ARG` whether or not the key exists. A value
/// larger than `out_cap` is discovered at write time (after the lookup, which the engine
/// counts as the hit it was) and also returns `BAD_ARG` — the host resizes and retries.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_get_sync(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    read_value(id, &key, out_ptr, out_cap, out_len_ptr, true)
}

/// Look up `key` **without** counting a hit or marking the entry visited for SIEVE.
/// Same wire format, probe mode and error codes as [`__blaze_cache_get_sync`].
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_peek(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    read_value(id, &key, out_ptr, out_cap, out_len_ptr, false)
}

/// [`__blaze_cache_get_sync`] with the key read from the persistent key scratch
/// ([`__blaze_scratch_reserve`]) instead of the arena. Infrastructure export (not in the
/// high-level schema): the typed runtime encodes a repeated key once and reuses it.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_get_raw(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    match with_scratch_key(key_ptr, key_len, |key| {
        read_value(id, key, out_ptr, out_cap, out_len_ptr, true)
    }) {
        Some(code) => code,
        None => ErrorCode::BadArg.as_return(),
    }
}

/// Remaining TTL for `key`, written as one little-endian `u64` to `out_ptr` (8 bytes):
/// `u64::MAX` = no deadline, otherwise milliseconds left.
///
/// Returns `0` on success, `-1` when the key is absent or expired (nothing written), and the
/// usual negative codes for a bad id or out-of-bounds `out_ptr`. Metadata-only: no hit
/// counter, no SIEVE visit, no expiry removal.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_ttl(id: u32, key_ptr: u32, key_len: u32, out_ptr: u32) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, 8) {
        return ErrorCode::BadArg.as_return();
    }
    let ttl = match cache::with_registry(|registry| registry.ttl(id, &key)) {
        Ok(ttl) => ttl,
        Err(code) => return code.as_return(),
    };
    match ttl {
        None => ErrorCode::Miss.as_return(),
        Some(remaining) => {
            // `Never` is the sentinel; a real remainder is clamped below it so the two
            // states stay distinguishable even for absurd durations.
            let ms = remaining.map_or(u64::MAX, |duration| {
                u64::try_from(duration.as_millis())
                    .unwrap_or(u64::MAX - 1)
                    .min(u64::MAX - 1)
            });
            match arena::write_out(out_ptr, 8, &ms.to_le_bytes()) {
                Ok(()) => ErrorCode::Ok.as_return(),
                Err(()) => ErrorCode::BadArg.as_return(),
            }
        }
    }
}

/// Renew, clear or leave `key`'s deadline and mark it visited.
///
/// `ttl_present = 0` passes no deadline (only marks the entry visited, like a read);
/// `ttl_present = 1` sets it to `ttl_ms`, where `0` clears the deadline. Returns `0` when the
/// entry was touched, `-1` when it is absent or expired, and the usual negative codes for a
/// bad id, bad pointer or `ttl_present > 1`. The generation does not advance.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_touch(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    ttl_present: u32,
    ttl_ms: u64,
) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let ttl = match ttl_present {
        0 => None,
        1 => Some(Duration::from_millis(ttl_ms)),
        _ => return ErrorCode::BadArg.as_return(),
    };
    cache::with_registry(|registry| match registry.touch(id, &key, ttl) {
        Ok(true) => ErrorCode::Ok.as_return(),
        Ok(false) => ErrorCode::Miss.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Write an already built record under ADR-0007's out-buffer protocol: the length word
/// always goes to `out_len_ptr`; probe mode `(0, 0)` writes nothing else; a too-small buffer
/// returns `BAD_ARG` with the required length still written.
fn write_record(out_ptr: u32, out_cap: u32, out_len_ptr: u32, record: &[u8]) -> i32 {
    let len = u32::try_from(record.len()).unwrap_or(u32::MAX);
    if let Err(()) = arena::write_u32(out_len_ptr, len) {
        return ErrorCode::BadArg.as_return();
    }
    if out_ptr == 0 && out_cap == 0 {
        return ErrorCode::Ok.as_return();
    }
    match arena::write_out(out_ptr, out_cap, record) {
        Ok(()) => ErrorCode::Ok.as_return(),
        Err(()) => ErrorCode::BadArg.as_return(),
    }
}

/// One element of a `get_many` result: `[u32 present][u32 kind][u32 len][bytes]`.
fn value_element(value: Option<&StoredValue>) -> Vec<u8> {
    match value {
        None => {
            let mut element = Vec::with_capacity(12);
            element.extend_from_slice(&0u32.to_le_bytes()); // present
            element.extend_from_slice(&0u32.to_le_bytes()); // kind
            element.extend_from_slice(&0u32.to_le_bytes()); // len
            element
        }
        Some(StoredValue::Ref(handle)) => {
            let bytes = handle.to_le_bytes();
            let mut element = Vec::with_capacity(16);
            element.extend_from_slice(&1u32.to_le_bytes()); // present
            element.extend_from_slice(&0u32.to_le_bytes()); // kind = Ref
            element.extend_from_slice(&4u32.to_le_bytes()); // len
            element.extend_from_slice(&bytes);
            element
        }
        Some(StoredValue::Bytes(bytes)) => {
            let mut element = Vec::with_capacity(12 + bytes.len());
            element.extend_from_slice(&1u32.to_le_bytes()); // present
            element.extend_from_slice(&1u32.to_le_bytes()); // kind = Bytes
            element.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            element.extend_from_slice(bytes);
            element
        }
    }
}

/// Meta record (ADR-0008):
/// `[u32 id][u32 ttl_present][u64 ttl_ms][u32 tag_count][u32 key_len][key][tags…]`.
fn meta_bytes(meta: &cache::MetaSnapshot) -> Vec<u8> {
    let mut out = Vec::with_capacity(24 + meta.key.len());
    out.extend_from_slice(&meta.id.to_le_bytes());
    match meta.ttl_ms {
        Some(ms) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&ms.to_le_bytes());
        }
        None => {
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&0u64.to_le_bytes());
        }
    }
    out.extend_from_slice(&(meta.tags.len() as u32).to_le_bytes());
    out.extend_from_slice(&(meta.key.len() as u32).to_le_bytes());
    out.extend_from_slice(meta.key.as_bytes());
    for tag in &meta.tags {
        out.extend_from_slice(&(tag.len() as u32).to_le_bytes());
        out.extend_from_slice(tag.as_bytes());
    }
    out
}

/// Entry record = meta record followed by `[u32 kind][u32 value_len][value bytes]`.
fn entry_bytes(entry: &cache::EntrySnapshot) -> Vec<u8> {
    let mut out = meta_bytes(&entry.meta);
    match &entry.value {
        StoredValue::Ref(handle) => {
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&4u32.to_le_bytes());
            out.extend_from_slice(&handle.to_le_bytes());
        }
        StoredValue::Bytes(bytes) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            out.extend_from_slice(bytes);
        }
    }
    out
}

/// A list record of UTF-8 tag strings.
fn tag_list(tags: &[String]) -> Vec<u8> {
    let mut writer = record::ListWriter::new();
    for tag in tags {
        writer.push(tag.as_bytes());
    }
    writer.finish()
}

/// Read a key from the arena. Keys are UTF-8 strings (ADR-0009): the wire is a pointer +
/// length, but invalid UTF-8 is `BAD_ARG`.
fn read_key(ptr: u32, len: u32) -> Result<String, ()> {
    let bytes = arena::read(ptr, len)?;
    String::from_utf8(bytes).map_err(|_| ())
}

/// Decode a list record whose elements are UTF-8 key strings.
fn key_elements(record: &[u8]) -> Result<Vec<&str>, ()> {
    record::list_elements(record)?
        .into_iter()
        .map(|element| std::str::from_utf8(element).map_err(|_| ()))
        .collect()
}

/// Run `f` on the UTF-8 key at `ptr`/`len` in the persistent key scratch.
fn with_scratch_key<R>(ptr: u32, len: u32, f: impl FnOnce(&str) -> R) -> Option<R> {
    scratch::with_key(ptr, len, |bytes| std::str::from_utf8(bytes).ok().map(f)).flatten()
}

/// Run `f` on the UTF-8 tag at `ptr`/`len` in the persistent tag scratch.
fn with_scratch_tag<R>(ptr: u32, len: u32, f: impl FnOnce(&str) -> R) -> Option<R> {
    scratch::with_tag(ptr, len, |bytes| std::str::from_utf8(bytes).ok().map(f)).flatten()
}

/// One parsed `set_many_meta` entry.
struct MetaEntry {
    key: String,
    ttl_ms: u64,
    tags: Vec<String>,
}

/// Parse a `set_many_meta` request: a list of
/// `[key_len][ttl_lo][ttl_hi][tag_count][tags_len][key][tags…]` elements.
fn parse_set_many_meta(request: &[u8]) -> Result<Vec<MetaEntry>, ()> {
    let elements = record::list_elements(request)?;
    let mut entries = Vec::with_capacity(elements.len());
    for element in elements {
        let mut at = 0usize;
        let key_len = record::take_u32(element, &mut at)?;
        let ttl_lo = record::take_u32(element, &mut at)?;
        let ttl_hi = record::take_u32(element, &mut at)?;
        let tag_count = record::take_u32(element, &mut at)?;
        let tags_len = record::take_u32(element, &mut at)?;
        let key = String::from_utf8(record::take_bytes(element, &mut at, key_len)?.to_vec())
            .map_err(|_| ())?;
        let tag_bytes = record::take_bytes(element, &mut at, tags_len)?;
        if at != element.len() {
            return Err(());
        }
        if tag_count as usize > tag_bytes.len() / 4 {
            return Err(());
        }
        let mut tags = Vec::with_capacity(tag_count as usize);
        let mut tag_at = 0usize;
        for _ in 0..tag_count {
            let len = record::take_u32(tag_bytes, &mut tag_at)?;
            let bytes = record::take_bytes(tag_bytes, &mut tag_at, len)?;
            tags.push(std::str::from_utf8(bytes).map_err(|_| ())?.to_string());
        }
        if tag_at != tag_bytes.len() {
            return Err(());
        }
        entries.push(MetaEntry {
            key,
            ttl_ms: (u64::from(ttl_hi) << 32) | u64::from(ttl_lo),
            tags,
        });
    }
    Ok(entries)
}

/// Look up every key in `keys` (a list record of key byte ranges).
///
/// Writes a list record whose elements are `[present][kind][len][bytes]`: `present = 0` for
/// a miss, kind `0` = Ref (4-byte handle), kind `1` = Bytes. Same out-buffer protocol as
/// [`__blaze_cache_get_sync`]. Every key counts as a hit or miss, exactly like `get_sync`.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_get_many(
    id: u32,
    keys_ptr: u32,
    keys_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let keys = match arena::read(keys_ptr, keys_len) {
        Ok(keys) => keys,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let keys = match key_elements(&keys) {
        Ok(keys) => keys,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| {
        if let Err(code) = registry.check_live(id) {
            return code.as_return();
        }
        let mut writer = record::ListWriter::new();
        for key in &keys {
            let element = match registry.get(id, key) {
                Ok(value) => value_element(value),
                Err(code) => return code.as_return(),
            };
            writer.push(&element);
        }
        write_record(out_ptr, out_cap, out_len_ptr, &writer.finish())
    })
}

/// Presence for every key in `keys` (a list record): writes `[u32 count][u8 flags…]`.
/// Same out-buffer protocol as [`__blaze_cache_get_sync`]; no stats, no expiry mutation.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_has_many(
    id: u32,
    keys_ptr: u32,
    keys_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let keys = match arena::read(keys_ptr, keys_len) {
        Ok(keys) => keys,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let keys = match key_elements(&keys) {
        Ok(keys) => keys,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| {
        if let Err(code) = registry.check_live(id) {
            return code.as_return();
        }
        let mut out = Vec::with_capacity(4 + keys.len());
        out.extend_from_slice(&(keys.len() as u32).to_le_bytes());
        for key in &keys {
            match registry.has(id, key) {
                Ok(true) => out.push(1),
                Ok(false) => out.push(0),
                Err(code) => return code.as_return(),
            }
        }
        write_record(out_ptr, out_cap, out_len_ptr, &out)
    })
}

/// Remove every key in `keys` (a list record): writes `[u32 count][u8 removed…]`.
/// Each removal bumps the generation, exactly like [`__blaze_cache_delete`].
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_delete_many(
    id: u32,
    keys_ptr: u32,
    keys_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let keys = match arena::read(keys_ptr, keys_len) {
        Ok(keys) => keys,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let keys = match key_elements(&keys) {
        Ok(keys) => keys,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| {
        if let Err(code) = registry.check_live(id) {
            return code.as_return();
        }
        let mut out = Vec::with_capacity(4 + keys.len());
        out.extend_from_slice(&(keys.len() as u32).to_le_bytes());
        for key in &keys {
            match registry.delete(id, key) {
                Ok(true) => out.push(1),
                Ok(false) => out.push(0),
                Err(code) => return code.as_return(),
            }
        }
        write_record(out_ptr, out_cap, out_len_ptr, &out)
    })
}

/// One entry of a `set_many` request, fully parsed and validated.
struct SetEntry {
    key: String,
    value: StoredValue,
    ttl_ms: u64,
    tags: Vec<String>,
}

/// Parse the `set_many` request record (a list record of entry elements, ADR-0007).
///
/// Element layout, little-endian:
///
/// ```text
/// [u32 key_len][u32 kind][u32 value_ref][u32 value_len]
/// [u32 ttl_lo][u32 ttl_hi][u32 tag_count][u32 tags_len]
/// [key bytes][value bytes (kind 1 only)][tags: tag_count × [u32 len][UTF-8]]
/// ```
///
/// Every element is validated before any entry is stored: bad kind, truncated section,
/// trailing bytes or non-UTF-8 tags reject the whole request.
fn parse_set_many(request: &[u8]) -> Result<Vec<SetEntry>, ()> {
    let elements = record::list_elements(request)?;
    let mut entries = Vec::with_capacity(elements.len());
    for element in elements {
        let mut at = 0usize;
        let key_len = record::take_u32(element, &mut at)?;
        let kind = record::take_u32(element, &mut at)?;
        let value_ref = record::take_u32(element, &mut at)?;
        let value_len = record::take_u32(element, &mut at)?;
        let ttl_lo = record::take_u32(element, &mut at)?;
        let ttl_hi = record::take_u32(element, &mut at)?;
        let tag_count = record::take_u32(element, &mut at)?;
        let tags_len = record::take_u32(element, &mut at)?;

        let key = String::from_utf8(record::take_bytes(element, &mut at, key_len)?.to_vec())
            .map_err(|_| ())?;
        let value = match kind {
            0 => StoredValue::Ref(value_ref),
            1 => StoredValue::Bytes(record::take_bytes(element, &mut at, value_len)?.to_vec()),
            _ => return Err(()),
        };
        let tag_bytes = record::take_bytes(element, &mut at, tags_len)?;
        if at != element.len() {
            return Err(()); // trailing bytes are a malformed element
        }
        // Bound the count by the buffer before reserving: each tag needs 4 header bytes.
        if tag_count as usize > tag_bytes.len() / 4 {
            return Err(());
        }
        let mut tags = Vec::with_capacity(tag_count as usize);
        let mut tag_at = 0usize;
        for _ in 0..tag_count {
            let len = record::take_u32(tag_bytes, &mut tag_at)?;
            let bytes = record::take_bytes(tag_bytes, &mut tag_at, len)?;
            tags.push(std::str::from_utf8(bytes).map_err(|_| ())?.to_string());
        }
        if tag_at != tag_bytes.len() {
            return Err(());
        }
        entries.push(SetEntry {
            key,
            value,
            ttl_ms: (u64::from(ttl_hi) << 32) | u64::from(ttl_lo),
            tags,
        });
    }
    Ok(entries)
}

/// Batch `set`: `entries` is a list record of entry requests (layout in [`parse_set_many`]).
///
/// Writes `[u32 count][i32 status; count]` (the fixed-size list form): one status per entry,
/// `0` on success or the negated error code. The whole request is validated before any entry
/// is stored; every successful store bumps the generation like [`__blaze_cache_set`].
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_set_many(
    id: u32,
    entries_ptr: u32,
    entries_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let request = match arena::read(entries_ptr, entries_len) {
        Ok(request) => request,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let entries = match parse_set_many(&request) {
        Ok(entries) => entries,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| {
        if let Err(code) = registry.check_live(id) {
            return code.as_return();
        }
        let mut out = Vec::with_capacity(4 + entries.len() * 4);
        out.extend_from_slice(&(entries.len() as u32).to_le_bytes());
        for entry in entries {
            let code = match registry.set(id, &entry.key, entry.value, entry.ttl_ms, entry.tags) {
                Ok(()) => 0i32,
                Err(code) => code.as_return(),
            };
            out.extend_from_slice(&code.to_le_bytes());
        }
        write_record(out_ptr, out_cap, out_len_ptr, &out)
    })
}

/// Decode a `set`-style value input: kind `0` = Ref handle, kind `1` = arena bytes.
fn value_input(kind: u32, value_ref_or_ptr: u32, value_len: u32) -> Result<StoredValue, ErrorCode> {
    match kind {
        0 => Ok(StoredValue::Ref(value_ref_or_ptr)),
        1 => arena::read(value_ref_or_ptr, value_len)
            .map(StoredValue::Bytes)
            .map_err(|()| ErrorCode::BadArg),
        _ => Err(ErrorCode::BadArg),
    }
}

/// Store one parsed entry: the shared tail of `set` and every raw setter.
fn set_entry(id: u32, key: &str, value: StoredValue, ttl_ms: u64, tags: Vec<String>) -> i32 {
    cache::with_registry(
        |registry| match registry.set(id, key, value, ttl_ms, tags) {
            Ok(()) => ErrorCode::Ok.as_return(),
            Err(code) => code.as_return(),
        },
    )
}

/// Insert or overwrite `key`.
///
/// `kind` selects the value encoding: `0` = `Ref` (a `u32` handle in `value_ref_or_ptr`,
/// `value_len` ignored) or `1` = `Bytes` (arena pointer + length); anything else is
/// `BAD_ARG`. `ttl_ms == 0` means no TTL. Tags arrive as `[u32 byte_len][UTF-8 bytes]…`
/// records; a truncated record or invalid UTF-8 is `BAD_ARG`. Every input is parsed before
/// the engine is touched, so a rejected `set` mutates nothing. Success bumps the generation.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_set(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    kind: u32,
    value_ref_or_ptr: u32,
    value_len: u32,
    ttl_ms: u64,
    tags_ptr: u32,
    tags_len: u32,
) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let value = match value_input(kind, value_ref_or_ptr, value_len) {
        Ok(value) => value,
        Err(code) => return code.as_return(),
    };
    let tags = match arena::read_tags(tags_ptr, tags_len) {
        Ok(tags) => tags,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };

    set_entry(id, &key, value, ttl_ms, tags)
}

/// [`__blaze_cache_set`] with the key read from the persistent key scratch
/// ([`__blaze_scratch_reserve`]) and no tags.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_set_raw(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    kind: u32,
    value_ref_or_ptr: u32,
    value_len: u32,
    ttl_ms: u64,
) -> i32 {
    arena::end_epoch();
    let value = match value_input(kind, value_ref_or_ptr, value_len) {
        Ok(value) => value,
        Err(code) => return code.as_return(),
    };
    match with_scratch_key(key_ptr, key_len, |key| {
        set_entry(id, key, value, ttl_ms, Vec::new())
    }) {
        Some(code) => code,
        None => ErrorCode::BadArg.as_return(),
    }
}

/// [`__blaze_cache_set_raw`] with one tag read from the tag scratch (raw UTF-8 bytes, no
/// length prefix).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_set_raw_one_tag(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    kind: u32,
    value_ref_or_ptr: u32,
    value_len: u32,
    ttl_ms: u64,
    tag_ptr: u32,
    tag_len: u32,
) -> i32 {
    arena::end_epoch();
    let value = match value_input(kind, value_ref_or_ptr, value_len) {
        Ok(value) => value,
        Err(code) => return code.as_return(),
    };
    let tag = match with_scratch_tag(tag_ptr, tag_len, str::to_string) {
        Some(tag) => tag,
        None => return ErrorCode::BadArg.as_return(),
    };
    match with_scratch_key(key_ptr, key_len, |key| {
        set_entry(id, key, value, ttl_ms, vec![tag])
    }) {
        Some(code) => code,
        None => ErrorCode::BadArg.as_return(),
    }
}

/// [`__blaze_cache_set_raw`] with tags read from the tag scratch as
/// `[u32 len][UTF-8 bytes]…` records.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_set_raw_tags(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    kind: u32,
    value_ref_or_ptr: u32,
    value_len: u32,
    ttl_ms: u64,
    tags_ptr: u32,
    tags_len: u32,
) -> i32 {
    arena::end_epoch();
    let value = match value_input(kind, value_ref_or_ptr, value_len) {
        Ok(value) => value,
        Err(code) => return code.as_return(),
    };
    let tags = match scratch::with_tag(tags_ptr, tags_len, record::parse_tags) {
        Some(Ok(tags)) => tags,
        _ => return ErrorCode::BadArg.as_return(),
    };
    match with_scratch_key(key_ptr, key_len, |key| {
        set_entry(id, key, value, ttl_ms, tags)
    }) {
        Some(code) => code,
        None => ErrorCode::BadArg.as_return(),
    }
}

/// [`__blaze_cache_delete`] with the key read from the persistent key scratch.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_delete_raw(id: u32, key_ptr: u32, key_len: u32) -> i32 {
    arena::end_epoch();
    match with_scratch_key(key_ptr, key_len, |key| {
        cache::with_registry(|registry| match registry.delete(id, key) {
            Ok(true) => ErrorCode::Ok.as_return(),
            Ok(false) => ErrorCode::Miss.as_return(),
            Err(code) => code.as_return(),
        })
    }) {
        Some(code) => code,
        None => ErrorCode::BadArg.as_return(),
    }
}

// ── ids ──────────────────────────────────────────────────────────────────────

/// Turn on the stable-id index for `id`. By-id lookups only work afterwards.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_enable_ids(id: u32) -> i32 {
    cache::with_registry(|registry| match registry.enable_ids(id) {
        Ok(()) => ErrorCode::Ok.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Insert a metadata-only entry and write its stable id to `out_ptr` (4 bytes).
///
/// The value stays in the host's `Map<id, V>`; wasm stores a placeholder handle. Tags use
/// the same `[u32 len][UTF-8]…` records as `set`. Bumps the generation.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_set_meta(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    ttl_ms: u64,
    tags_ptr: u32,
    tags_len: u32,
    out_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let tags = match arena::read_tags(tags_ptr, tags_len) {
        Ok(tags) => tags,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    match cache::with_registry(|registry| registry.set_meta(id, &key, ttl_ms, tags)) {
        Ok(entry_id) => match arena::write_out(out_ptr, 4, &entry_id.to_le_bytes()) {
            Ok(()) => ErrorCode::Ok.as_return(),
            Err(()) => ErrorCode::BadArg.as_return(),
        },
        Err(code) => code.as_return(),
    }
}

/// Batch `set_meta`: a list of
/// `[key_len][ttl_lo][ttl_hi][tag_count][tags_len][key][tags…]` elements; writes
/// `[u32 count][u32 id; count]`.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_set_many_meta(
    id: u32,
    request_ptr: u32,
    request_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let request = match arena::read(request_ptr, request_len) {
        Ok(request) => request,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let entries = match parse_set_many_meta(&request) {
        Ok(entries) => entries,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| {
        if let Err(code) = registry.check_live(id) {
            return code.as_return();
        }
        let mut out = Vec::with_capacity(4 + entries.len() * 4);
        out.extend_from_slice(&(entries.len() as u32).to_le_bytes());
        for entry in entries {
            match registry.set_meta(id, &entry.key, entry.ttl_ms, entry.tags) {
                Ok(entry_id) => out.extend_from_slice(&entry_id.to_le_bytes()),
                Err(code) => return code.as_return(),
            }
        }
        write_record(out_ptr, out_cap, out_len_ptr, &out)
    })
}

/// Hit/SIEVE-touching lookup by stable id: `0` alive, `-1` not.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_get_by_id(id: u32, entry_id: u32) -> i32 {
    cache::with_registry(|registry| match registry.get_by_id(id, entry_id) {
        Ok(true) => ErrorCode::Ok.as_return(),
        Ok(false) => ErrorCode::Miss.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Observation-only presence by id (no stats, no SIEVE).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_peek_by_id(id: u32, entry_id: u32) -> i32 {
    cache::with_registry(|registry| match registry.peek_by_id(id, entry_id) {
        Ok(true) => ErrorCode::Ok.as_return(),
        Ok(false) => ErrorCode::Miss.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Existence by id (no stats, no SIEVE).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_has_by_id(id: u32, entry_id: u32) -> i32 {
    cache::with_registry(|registry| match registry.has_by_id(id, entry_id) {
        Ok(true) => ErrorCode::Ok.as_return(),
        Ok(false) => ErrorCode::Miss.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Count one host-side miss (the value map resolved it without a wasm lookup).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_record_miss(id: u32) -> i32 {
    cache::with_registry(|registry| match registry.record_miss(id) {
        Ok(()) => ErrorCode::Ok.as_return(),
        Err(code) => code.as_return(),
    })
}

// ── metadata / tags / enumeration ────────────────────────────────────────────

/// Metadata for one key (the Meta record); `-1` when the key is absent or expired.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_entry_meta(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| match registry.entry_meta(id, &key) {
        Ok(Some(meta)) => write_record(out_ptr, out_cap, out_len_ptr, &meta_bytes(&meta)),
        Ok(None) => ErrorCode::Miss.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Metadata for every live entry: a list of Meta records.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_entries_meta(
    id: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| match registry.entries_meta(id) {
        Ok(metas) => {
            let mut writer = record::ListWriter::new();
            for meta in &metas {
                writer.push(&meta_bytes(meta));
            }
            write_record(out_ptr, out_cap, out_len_ptr, &writer.finish())
        }
        Err(code) => code.as_return(),
    })
}

/// Full entry for one key: the Meta record plus `[u32 kind][u32 value_len][value bytes]`.
/// `-1` when the key is absent or expired.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_entry(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| match registry.entry(id, &key) {
        Ok(Some(entry)) => write_record(out_ptr, out_cap, out_len_ptr, &entry_bytes(&entry)),
        Ok(None) => ErrorCode::Miss.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Every live entry: a list of Entry records.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_entries(
    id: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| match registry.entries(id) {
        Ok(entries) => {
            let mut writer = record::ListWriter::new();
            for entry in &entries {
                writer.push(&entry_bytes(entry));
            }
            write_record(out_ptr, out_cap, out_len_ptr, &writer.finish())
        }
        Err(code) => code.as_return(),
    })
}

/// Tags of one key: a list record of UTF-8 strings (empty when the key is unknown).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_tags_of(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| match registry.tags_of(id, &key) {
        Ok(tags) => write_record(out_ptr, out_cap, out_len_ptr, &tag_list(&tags)),
        Err(code) => code.as_return(),
    })
}

/// Whether `key` carries `tag` (a UTF-8 string): `0` yes, `-1` no or absent.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_has_tag(
    id: u32,
    key_ptr: u32,
    key_len: u32,
    tag_ptr: u32,
    tag_len: u32,
) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let tag_bytes = match arena::read(tag_ptr, tag_len) {
        Ok(tag) => tag,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let tag = match std::str::from_utf8(&tag_bytes) {
        Ok(tag) => tag,
        Err(_) => return ErrorCode::BadArg.as_return(),
    };
    cache::with_registry(|registry| match registry.has_tag(id, &key, tag) {
        Ok(true) => ErrorCode::Ok.as_return(),
        Ok(false) => ErrorCode::Miss.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Every live key: a list record of raw key byte ranges.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_keys(id: u32, out_ptr: u32, out_cap: u32, out_len_ptr: u32) -> i32 {
    arena::end_epoch();
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| match registry.keys(id) {
        Ok(keys) => write_record(out_ptr, out_cap, out_len_ptr, &record::key_list(&keys)),
        Err(code) => code.as_return(),
    })
}

/// Every live key carrying `tag`: a list record of raw key byte ranges.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_keys_with_tag(
    id: u32,
    tag_ptr: u32,
    tag_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let tag_bytes = match arena::read(tag_ptr, tag_len) {
        Ok(tag) => tag,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let tag = match std::str::from_utf8(&tag_bytes) {
        Ok(tag) => tag,
        Err(_) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(|registry| match registry.keys_with_tag(id, tag) {
        Ok(keys) => write_record(out_ptr, out_cap, out_len_ptr, &record::key_list(&keys)),
        Err(code) => code.as_return(),
    })
}

/// Remove every entry carrying any of `tags` (UTF-8 records); writes the removed keys as a
/// list record and bumps the generation when anything was removed.
///
/// Probe mode reports the length for entries live at probe time **without removing
/// anything**. A tag member that expired but has not been reclaimed yet is removed by the
/// write and can make the record longer than the probe promised; the write then returns
/// `BAD_ARG` after the removal. Exact sizing is a tracked 0.4.0 follow-up.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_invalidate_tags(
    id: u32,
    tags_ptr: u32,
    tags_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let tags = match arena::read_tags(tags_ptr, tags_len) {
        Ok(tags) => tags,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    if out_ptr == 0 && out_cap == 0 {
        // Probe: report the length without removing anything (a probe must not mutate).
        return cache::with_registry(|registry| match registry.invalidation_len(id, &tags) {
            Ok(len) => match arena::write_u32(out_len_ptr, len) {
                Ok(()) => ErrorCode::Ok.as_return(),
                Err(()) => ErrorCode::BadArg.as_return(),
            },
            Err(code) => code.as_return(),
        });
    }
    cache::with_registry(|registry| match registry.invalidate_tags(id, &tags) {
        Ok(removed) => write_record(out_ptr, out_cap, out_len_ptr, &record::key_list(&removed)),
        Err(code) => code.as_return(),
    })
}

// ── indexes / query ─────────────────────────────────────────────────────────

/// Query filter flag bits (ADR-0008 C).
const QUERY_PREFIX: u32 = 1 << 0;
const QUERY_TAGS_ANY: u32 = 1 << 1;
const QUERY_TAGS_ALL: u32 = 1 << 2;
const QUERY_TAGS_NONE: u32 = 1 << 3;
const QUERY_TTL_MIN: u32 = 1 << 4;
const QUERY_TTL_MAX: u32 = 1 << 5;
const QUERY_KEYS: u32 = 1 << 6;
const QUERY_CURSOR: u32 = 1 << 7;
const QUERY_WITH_TOTAL: u32 = 1 << 8;
const QUERY_KNOWN: u32 = (1 << 9) - 1;

/// The parsed query filter, owning its strings so `QueryFilter<'_>` can borrow them.
struct QueryInput {
    prefix: Option<String>,
    tags_any: Vec<String>,
    tags_all: Vec<String>,
    tags_none: Vec<String>,
    ttl_min_ms: Option<f64>,
    ttl_max_ms: Option<f64>,
    keys: Option<Vec<String>>,
    limit: usize,
    cursor: Option<String>,
    with_total: bool,
}

impl QueryInput {
    fn as_filter(&self) -> QueryFilter<'_> {
        QueryFilter {
            prefix: self.prefix.as_deref(),
            tags_any: &self.tags_any,
            tags_all: &self.tags_all,
            tags_none: &self.tags_none,
            ttl_min_ms: self.ttl_min_ms,
            ttl_max_ms: self.ttl_max_ms,
            keys: self.keys.as_deref(),
            limit: self.limit,
            cursor: self.cursor.as_deref(),
            with_total: self.with_total,
        }
    }
}

/// Read a length-prefixed UTF-8 string section.
fn take_str(record: &[u8], at: &mut usize) -> Result<String, ()> {
    let len = record::take_u32(record, at)?;
    let raw = record::take_bytes(record, at, len)?;
    Ok(std::str::from_utf8(raw).map_err(|_| ())?.to_string())
}

/// Read a length-prefixed list-record section of UTF-8 strings.
fn take_str_list(record: &[u8], at: &mut usize) -> Result<Vec<String>, ()> {
    let len = record::take_u32(record, at)?;
    let section = record::take_bytes(record, at, len)?;
    record::list_elements(section)?
        .into_iter()
        .map(|element| {
            std::str::from_utf8(element)
                .map(str::to_string)
                .map_err(|_| ())
        })
        .collect()
}

/// Parse a Query filter record, version 1 (ADR-0008 C). Unknown flags, a bad version,
/// `limit == 0`, a reserved word or trailing bytes are all rejected.
fn parse_query_filter(bytes: &[u8]) -> Result<QueryInput, ()> {
    let mut at = 0usize;
    if record::take_u32(bytes, &mut at)? != 1 {
        return Err(());
    }
    let flags = record::take_u32(bytes, &mut at)?;
    if flags & !QUERY_KNOWN != 0 {
        return Err(());
    }
    let limit = record::take_u32(bytes, &mut at)? as usize;
    if record::take_u32(bytes, &mut at)? != 0 {
        return Err(()); // reserved
    }
    let ttl_min = record::take_f64(bytes, &mut at)?;
    let ttl_max = record::take_f64(bytes, &mut at)?;

    let prefix = if flags & QUERY_PREFIX != 0 {
        Some(take_str(bytes, &mut at)?)
    } else {
        None
    };
    let tags_any = if flags & QUERY_TAGS_ANY != 0 {
        take_str_list(bytes, &mut at)?
    } else {
        Vec::new()
    };
    let tags_all = if flags & QUERY_TAGS_ALL != 0 {
        take_str_list(bytes, &mut at)?
    } else {
        Vec::new()
    };
    let tags_none = if flags & QUERY_TAGS_NONE != 0 {
        take_str_list(bytes, &mut at)?
    } else {
        Vec::new()
    };
    let keys = if flags & QUERY_KEYS != 0 {
        Some(take_str_list(bytes, &mut at)?)
    } else {
        None
    };
    let cursor = if flags & QUERY_CURSOR != 0 {
        Some(take_str(bytes, &mut at)?)
    } else {
        None
    };
    if at != bytes.len() || limit == 0 {
        return Err(());
    }
    Ok(QueryInput {
        prefix,
        tags_any,
        tags_all,
        tags_none,
        ttl_min_ms: (flags & QUERY_TTL_MIN != 0)
            .then_some(ttl_min)
            .filter(|v| v.is_finite()),
        ttl_max_ms: (flags & QUERY_TTL_MAX != 0)
            .then_some(ttl_max)
            .filter(|v| v.is_finite()),
        keys,
        limit,
        cursor,
        with_total: flags & QUERY_WITH_TOTAL != 0,
    })
}

/// One query row (ADR-0008 C):
/// `[u32 key_len][key][u32 ttl_present][f64 ttl_ms][u32 tag_count][tags…]`.
fn query_row_bytes(row: &cache::QueryRowSnapshot) -> Vec<u8> {
    let mut out = Vec::with_capacity(20 + row.key.len());
    out.extend_from_slice(&(row.key.len() as u32).to_le_bytes());
    out.extend_from_slice(row.key.as_bytes());
    match row.ttl_ms {
        Some(ms) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&ms.to_le_bytes());
        }
        None => {
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&0f64.to_le_bytes());
        }
    }
    out.extend_from_slice(&(row.tags.len() as u32).to_le_bytes());
    for tag in &row.tags {
        out.extend_from_slice(&(tag.len() as u32).to_le_bytes());
        out.extend_from_slice(tag.as_bytes());
    }
    out
}

/// One query page (ADR-0008 C):
/// `[version][row_count][total_present][total][next_cursor_len][rows_len][rows][cursor]`.
fn query_page_bytes(page: &cache::QueryPage) -> Vec<u8> {
    let mut rows = record::ListWriter::new();
    for row in &page.rows {
        rows.push(&query_row_bytes(row));
    }
    let rows = rows.finish();
    let cursor = page.next_cursor.as_deref().unwrap_or("").as_bytes();
    let total = page.total.unwrap_or(0).min(u64::from(u32::MAX)) as u32;
    let mut out = Vec::with_capacity(24 + rows.len() + cursor.len());
    out.extend_from_slice(&1u32.to_le_bytes()); // version
    out.extend_from_slice(&(page.rows.len() as u32).to_le_bytes());
    out.extend_from_slice(&(page.total.is_some() as u32).to_le_bytes());
    out.extend_from_slice(&total.to_le_bytes());
    out.extend_from_slice(&(cursor.len() as u32).to_le_bytes());
    out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
    out.extend_from_slice(&rows);
    out.extend_from_slice(cursor);
    out
}

/// Turn on the query indexes for `id` (query without them is `INDEXES_DISABLED`).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_enable_indexes(id: u32) -> i32 {
    cache::with_registry(|registry| match registry.enable_indexes(id) {
        Ok(()) => ErrorCode::Ok.as_return(),
        Err(code) => code.as_return(),
    })
}

/// One bounded metadata query page from a Query filter record (ADR-0008 C).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_query_keys(
    id: u32,
    filter_ptr: u32,
    filter_len: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let filter_bytes = match arena::read(filter_ptr, filter_len) {
        Ok(bytes) => bytes,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let filter = match parse_query_filter(&filter_bytes) {
        Ok(filter) => filter,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    cache::with_registry(
        |registry| match registry.query_keys(id, &filter.as_filter()) {
            Ok(page) => write_record(out_ptr, out_cap, out_len_ptr, &query_page_bytes(&page)),
            Err(code) => code.as_return(),
        },
    )
}

/// Number of matches, ignoring paging; writes one little-endian `u32` to `out_ptr`.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_query_count(
    id: u32,
    filter_ptr: u32,
    filter_len: u32,
    out_ptr: u32,
) -> i32 {
    arena::end_epoch();
    let filter_bytes = match arena::read(filter_ptr, filter_len) {
        Ok(bytes) => bytes,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    let filter = match parse_query_filter(&filter_bytes) {
        Ok(filter) => filter,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    if let Err(()) = arena::check_out(out_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    match cache::with_registry(|registry| registry.query_count(id, &filter.as_filter())) {
        Ok(count) => match arena::write_out(out_ptr, 4, &count.to_le_bytes()) {
            Ok(()) => ErrorCode::Ok.as_return(),
            Err(()) => ErrorCode::BadArg.as_return(),
        },
        Err(code) => code.as_return(),
    }
}

// ── drop log, stats and lifecycle ────────────────────────────────────────────

/// One drop record (ADR-0008 B):
/// `[id][reason][kind][key_len][value_len][key][value]`.
fn drop_bytes(dropped: &cache::DropSnapshot) -> Vec<u8> {
    let (kind, value_len) = match &dropped.value {
        StoredValue::Ref(_) => (0u32, 4u32),
        StoredValue::Bytes(bytes) => (1u32, bytes.len() as u32),
    };
    let mut out = Vec::with_capacity(20 + dropped.key.len() + value_len as usize);
    out.extend_from_slice(&dropped.id.to_le_bytes());
    out.extend_from_slice(&dropped.reason.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&(dropped.key.len() as u32).to_le_bytes());
    out.extend_from_slice(&value_len.to_le_bytes());
    out.extend_from_slice(dropped.key.as_bytes());
    match &dropped.value {
        StoredValue::Ref(handle) => out.extend_from_slice(&handle.to_le_bytes()),
        StoredValue::Bytes(bytes) => out.extend_from_slice(bytes),
    }
    out
}

/// Toggle drop tracking (`0` off, `1` on; off by default, disabling clears pending drops).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_set_drop_tracking(id: u32, enabled: u32) -> i32 {
    let enabled = match enabled {
        0 => false,
        1 => true,
        _ => return ErrorCode::BadArg.as_return(),
    };
    cache::with_registry(|registry| match registry.set_drop_tracking(id, enabled) {
        Ok(()) => ErrorCode::Ok.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Take the recorded drops as a list record of drop records. The list drains once: a probe
/// keeps it until the host reads it, and a retry returns the same list.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_drain_drops(
    id: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    let drops = match cache::with_registry(|registry| registry.drain_drops(id)) {
        Ok(drops) => drops,
        Err(code) => return code.as_return(),
    };
    let mut writer = record::ListWriter::new();
    for dropped in &drops {
        writer.push(&drop_bytes(dropped));
    }
    let encoded = writer.finish();
    if out_ptr == 0 && out_cap == 0 {
        return match arena::write_u32(out_len_ptr, encoded.len() as u32) {
            Ok(()) => ErrorCode::Ok.as_return(),
            Err(()) => ErrorCode::BadArg.as_return(),
        };
    }
    match arena::write_out(out_ptr, out_cap, &encoded) {
        Ok(()) => {
            cache::with_registry(|registry| registry.take_pending_drops(id));
            ErrorCode::Ok.as_return()
        }
        Err(()) => ErrorCode::BadArg.as_return(),
    }
}

/// Zero the cumulative counters (stored entries are untouched).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_reset_stats(id: u32) -> i32 {
    cache::with_registry(|registry| match registry.reset_stats(id) {
        Ok(()) => ErrorCode::Ok.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Live entry count, written as one little-endian `u32` to `out_ptr`.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_size(id: u32, out_ptr: u32) -> i32 {
    arena::end_epoch();
    if let Err(()) = arena::check_out(out_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    match cache::with_registry(|registry| registry.size(id)) {
        Ok(size) => match arena::write_out(out_ptr, 4, &size.to_le_bytes()) {
            Ok(()) => ErrorCode::Ok.as_return(),
            Err(()) => ErrorCode::BadArg.as_return(),
        },
        Err(code) => code.as_return(),
    }
}

/// Configured entry capacity, written as one little-endian `u32` to `out_ptr`.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_capacity(id: u32, out_ptr: u32) -> i32 {
    arena::end_epoch();
    if let Err(()) = arena::check_out(out_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    match cache::with_registry(|registry| registry.capacity(id)) {
        Ok(capacity) => match arena::write_out(out_ptr, 4, &capacity.to_le_bytes()) {
            Ok(()) => ErrorCode::Ok.as_return(),
            Err(()) => ErrorCode::BadArg.as_return(),
        },
        Err(code) => code.as_return(),
    }
}

/// Remove every entry (the generation bumps).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_clear(id: u32) -> i32 {
    cache::with_registry(|registry| match registry.clear(id) {
        Ok(()) => ErrorCode::Ok.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Remove expired entries and return their keys as a list record. A probe keeps the
/// removed list until the host reads it (a probe must not lose it).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_prune(
    id: u32,
    out_ptr: u32,
    out_cap: u32,
    out_len_ptr: u32,
) -> i32 {
    arena::end_epoch();
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_len_ptr, 4) {
        return ErrorCode::BadArg.as_return();
    }
    let keys = match cache::with_registry(|registry| registry.prune(id)) {
        Ok(keys) => keys,
        Err(code) => return code.as_return(),
    };
    let encoded = record::key_list(&keys);
    if out_ptr == 0 && out_cap == 0 {
        return match arena::write_u32(out_len_ptr, encoded.len() as u32) {
            Ok(()) => ErrorCode::Ok.as_return(),
            Err(()) => ErrorCode::BadArg.as_return(),
        };
    }
    match arena::write_out(out_ptr, out_cap, &encoded) {
        Ok(()) => {
            cache::with_registry(|registry| registry.take_pending_prune(id));
            ErrorCode::Ok.as_return()
        }
        Err(()) => ErrorCode::BadArg.as_return(),
    }
}

/// Pure presence probe: `0` (present) or `-1` (absent). No stats, no expiry mutation.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_has(id: u32, key_ptr: u32, key_len: u32) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    cache::with_registry(|registry| match registry.has(id, &key) {
        Ok(true) => ErrorCode::Ok.as_return(),
        Ok(false) => ErrorCode::Miss.as_return(),
        Err(code) => code.as_return(),
    })
}

/// [`__blaze_cache_has`] with the key read from the persistent key scratch.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_has_raw(id: u32, key_ptr: u32, key_len: u32) -> i32 {
    arena::end_epoch();
    match with_scratch_key(key_ptr, key_len, |key| {
        cache::with_registry(|registry| match registry.has(id, key) {
            Ok(true) => ErrorCode::Ok.as_return(),
            Ok(false) => ErrorCode::Miss.as_return(),
            Err(code) => code.as_return(),
        })
    }) {
        Some(code) => code,
        None => ErrorCode::BadArg.as_return(),
    }
}

/// Remove `key`: `0` when it existed (generation bumps), `-1` on a miss (nothing mutated).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_delete(id: u32, key_ptr: u32, key_len: u32) -> i32 {
    arena::end_epoch();
    let key = match read_key(key_ptr, key_len) {
        Ok(key) => key,
        Err(()) => return ErrorCode::BadArg.as_return(),
    };
    cache::with_registry(|registry| match registry.delete(id, &key) {
        Ok(true) => ErrorCode::Ok.as_return(),
        Ok(false) => ErrorCode::Miss.as_return(),
        Err(code) => code.as_return(),
    })
}

/// Write the 56-byte stats struct to `out_ptr`; `out_cap` must hold all of it.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_stats(id: u32, out_ptr: u32, out_cap: u32) -> i32 {
    arena::end_epoch();
    if (out_cap as usize) < STATS_LEN {
        return ErrorCode::BadArg.as_return();
    }
    if let Err(()) = arena::check_out(out_ptr, out_cap) {
        return ErrorCode::BadArg.as_return();
    }
    // `CacheStats` is owned, so the registry borrow ends before the arena write — only
    // `get_sync` (whose value is a borrow) needs the nested form.
    let stats = match cache::with_registry(|registry| registry.stats(id)) {
        Ok(stats) => stats,
        Err(code) => return code.as_return(),
    };
    match arena::write_out(out_ptr, out_cap, &stats_bytes(&stats)) {
        Ok(()) => ErrorCode::Ok.as_return(),
        Err(()) => ErrorCode::BadArg.as_return(),
    }
}

/// Consume an id: drop its cache, keep the tombstone, bump the generation. The id is dead
/// afterwards — every later op returns `-4` — but `__blaze_generation` still reports the
/// post-close value. Does not touch the arena (no epoch is armed).
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_cache_close(id: u32) -> i32 {
    cache::with_registry(|registry| match registry.close(id) {
        Ok(()) => ErrorCode::Ok.as_return(),
        Err(code) => code.as_return(),
    })
}

/// The mutation counter for `id`: starts at `1` when the cache opens, bumps on `set`,
/// `delete`-that-removed and `close`. `0` means the id was never issued — which is how a
/// host tells "fresh cache" from "bogus id" with one call. Does not touch the arena.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_generation(id: u32) -> u64 {
    cache::with_registry(|registry| registry.generation(id))
}

/// Advance the host-driven clock to `now_ms` (monotonic milliseconds — `performance.now()`
/// or `Date.now()` both work). wasm32 has no clock of its own (ADR-0002), so the host calls
/// this before ABI calls that can expire entries; a no-op off-wasm. Does not touch the arena.
#[allow(unsafe_code)] // the #[no_mangle] exception
#[no_mangle]
pub extern "C" fn __blaze_tick(now_ms: f64) {
    clock::set_now_ms(now_ms);
}

#[cfg(test)]
mod tests {
    use super::{
        __blaze_cache_open, __blaze_cache_set, __blaze_cache_stats, stats_bytes, ErrorCode,
        STATS_LEN,
    };
    use crate::engine::CacheStats;

    #[test]
    fn error_codes_match_the_plan_table() {
        assert_eq!(ErrorCode::Ok.code(), 0);
        assert_eq!(ErrorCode::Miss.code(), 1);
        assert_eq!(ErrorCode::BadArg.code(), 2);
        assert_eq!(ErrorCode::StaleView.code(), 3);
        assert_eq!(ErrorCode::Closed.code(), 4);
        assert_eq!(ErrorCode::Oom.code(), 5);
        assert_eq!(ErrorCode::IndexesDisabled.code(), 6);
    }

    #[test]
    fn exports_return_negated_codes_with_ok_staying_zero() {
        assert_eq!(ErrorCode::Ok.as_return(), 0);
        assert_eq!(ErrorCode::Miss.as_return(), -1);
        assert_eq!(ErrorCode::BadArg.as_return(), -2);
        assert_eq!(ErrorCode::StaleView.as_return(), -3);
        assert_eq!(ErrorCode::Closed.as_return(), -4);
        assert_eq!(ErrorCode::Oom.as_return(), -5);
        assert_eq!(ErrorCode::IndexesDisabled.as_return(), -6);
    }

    #[test]
    fn stats_bytes_are_seven_le_u64s_in_plan_order() {
        let stats = CacheStats {
            hits: 1,
            misses: 2,
            evictions: 3,
            expirations: 4,
            invalidations: 5,
            size: 6,
            capacity: 7,
        };
        let bytes = stats_bytes(&stats);
        assert_eq!(bytes.len(), STATS_LEN);
        for (i, expected) in [1u64, 2, 3, 4, 5, 6, 7].iter().enumerate() {
            let mut word = [0u8; 8];
            word.copy_from_slice(&bytes[i * 8..(i + 1) * 8]);
            assert_eq!(u64::from_le_bytes(word), *expected, "field {i}");
        }
    }

    #[test]
    fn stats_layout_is_56_bytes() {
        assert_eq!(STATS_LEN, 56, "the plan pins the stats struct at 56 bytes");
    }

    /// The plan pins `eviction = 0` (Sieve) as the only policy; anything else is
    /// `BAD_ARG`. Needs a non-zero config byte, so it lives here (unit test) rather than
    /// in the zeros-only integration suite.
    #[test]
    fn open_rejects_unknown_eviction_policy() {
        // Wipe the arena first so this test's allocations start fresh.
        let _ = __blaze_cache_stats(u32::MAX, 0, 0);

        // capacity = 2, eviction = 1 → rejected.
        let cfg = crate::arena::alloc(8);
        assert_ne!(cfg, 0);
        crate::arena::write_for_test(cfg, &[2, 0, 0, 0, 1, 0, 0, 0]);
        assert_eq!(
            __blaze_cache_open(cfg, 8),
            ErrorCode::BadArg.as_return(),
            "eviction 1 must be rejected"
        );

        // capacity = 2, eviction = 0 → accepted (the non-zero capacity path).
        let cfg = crate::arena::alloc(8);
        assert_ne!(cfg, 0);
        crate::arena::write_for_test(cfg, &[2, 0, 0, 0, 0, 0, 0, 0]);
        let id = __blaze_cache_open(cfg, 8);
        assert!(id > 0, "a valid config must open, got {id}");
    }

    /// A tag record whose declared length runs past the buffer is `BAD_ARG`.
    #[test]
    fn set_rejects_overrunning_tag_content() {
        let _ = __blaze_cache_stats(u32::MAX, 0, 0);
        let id = __blaze_cache_open(
            {
                let cfg = crate::arena::alloc(8);
                crate::arena::write_for_test(cfg, &[0, 0, 0, 0, 0, 0, 0, 0]);
                cfg
            },
            8,
        );
        assert!(id > 0);
        let key = crate::arena::alloc(4);
        assert_ne!(key, 0);

        // Header says 99 bytes of content, buffer holds 4 → overrun.
        let tags = crate::arena::alloc(8);
        assert_ne!(tags, 0);
        crate::arena::write_for_test(tags, &99u32.to_le_bytes());
        assert_eq!(
            __blaze_cache_set(id as u32, key, 4, 0, 7, 0, 0, tags, 8),
            ErrorCode::BadArg.as_return(),
            "a tag content overrun must be rejected"
        );
    }

    /// Tag bytes must be UTF-8.
    #[test]
    fn set_rejects_non_utf8_tags() {
        let _ = __blaze_cache_stats(u32::MAX, 0, 0);
        let id = __blaze_cache_open(
            {
                let cfg = crate::arena::alloc(8);
                crate::arena::write_for_test(cfg, &[0, 0, 0, 0, 0, 0, 0, 0]);
                cfg
            },
            8,
        );
        assert!(id > 0);
        let key = crate::arena::alloc(4);
        assert_ne!(key, 0);

        // One 1-byte tag whose byte is not valid UTF-8.
        let tags = crate::arena::alloc(8);
        assert_ne!(tags, 0);
        crate::arena::write_for_test(tags, &[1, 0, 0, 0, 0xFF, 0, 0, 0]);
        assert_eq!(
            __blaze_cache_set(id as u32, key, 4, 0, 7, 0, 0, tags, 8),
            ErrorCode::BadArg.as_return(),
            "non-UTF-8 tag bytes must be rejected"
        );
    }
}
