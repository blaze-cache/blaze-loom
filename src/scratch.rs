//! Persistent host scratch for the raw key/tag fast path (0.4.0).
//!
//! Unlike [`crate::arena`], these regions are **not** reset between operations: the host can
//! encode a key or tag buffer once and reuse it across many calls (the monorepo's
//! `KeyScratch`/`TagScratch` technique, ported here). A pointer returned by `reserve` is valid
//! until the next reserve that **grows** the region — growth may move the buffer, so the host
//! re-reads the pointer from `reserve` rather than caching it across a size change.
//!
//! Pointer model matches the arena: an absolute linear-memory address on `wasm32`, an
//! offset on native test targets, so the same `u32` round-trips on both. Offsets `0..8` are a
//! null zone, which keeps `0` unambiguously "no region" on every target.

use std::cell::RefCell;

/// Per-region cap. Growth is bounded like the arena's, so a hostile host length can never
/// abort the module on an enormous allocation.
pub(crate) const CAPACITY: usize = 1024 * 1024;

/// Offsets `0..NULL_ZONE` are never valid data (see the module docs).
const NULL_ZONE: usize = 8;

struct Scratch {
    buf: Vec<u8>,
}

impl Scratch {
    const fn new() -> Self {
        Self { buf: Vec::new() }
    }

    /// Ensure at least `len` bytes and return the region's address (`0` over the cap).
    /// Existing bytes are preserved across growth.
    fn reserve(&mut self, len: u32) -> u32 {
        let len = len as usize;
        if len > CAPACITY {
            return 0;
        }
        if self.buf.len() < NULL_ZONE {
            self.buf.resize(NULL_ZONE, 0);
        }
        let total = NULL_ZONE + len;
        if self.buf.len() < total {
            self.buf.resize(total, 0);
        }
        self.ptr_of(NULL_ZONE)
    }

    fn ptr_of(&self, off: usize) -> u32 {
        if cfg!(target_family = "wasm") {
            (self.buf.as_ptr() as usize + off) as u32
        } else {
            off as u32
        }
    }

    fn off_of(&self, ptr: u32, len: usize) -> Result<usize, ()> {
        if len == 0 {
            return Ok(NULL_ZONE); // canonical empty region: reading zero bytes is always safe
        }
        let off = if cfg!(target_family = "wasm") {
            (ptr as usize)
                .checked_sub(self.buf.as_ptr() as usize)
                .ok_or(())?
        } else {
            ptr as usize
        };
        if off < NULL_ZONE {
            return Err(());
        }
        let end = off.checked_add(len).ok_or(())?;
        if end > self.buf.len() {
            return Err(());
        }
        Ok(off)
    }

    #[cfg(test)]
    fn write_for_test(&mut self, ptr: u32, bytes: &[u8]) {
        let off = self
            .off_of(ptr, bytes.len())
            .expect("test scratch write in bounds");
        self.buf[off..off + bytes.len()].copy_from_slice(bytes);
    }
}

thread_local! {
    /// One key scratch per thread — on `wasm32` that is exactly one per instance.
    static KEY: RefCell<Scratch> = const { RefCell::new(Scratch::new()) };
    /// One tag scratch per thread, independent of the key region.
    static TAG: RefCell<Scratch> = const { RefCell::new(Scratch::new()) };
}

pub(crate) fn reserve_key(len: u32) -> u32 {
    KEY.with(|cell| cell.borrow_mut().reserve(len))
}

pub(crate) fn reserve_tag(len: u32) -> u32 {
    TAG.with(|cell| cell.borrow_mut().reserve(len))
}

/// Run `f` on the key bytes at `ptr`/`len`; `None` when the region is out of bounds.
pub(crate) fn with_key<R>(ptr: u32, len: u32, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
    KEY.with(|cell| {
        let scratch = cell.borrow();
        let off = scratch.off_of(ptr, len as usize).ok()?;
        let bytes = scratch.buf.get(off..off + len as usize)?;
        Some(f(bytes))
    })
}

/// Run `f` on the tag bytes at `ptr`/`len`; `None` when the region is out of bounds.
pub(crate) fn with_tag<R>(ptr: u32, len: u32, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
    TAG.with(|cell| {
        let scratch = cell.borrow();
        let off = scratch.off_of(ptr, len as usize).ok()?;
        let bytes = scratch.buf.get(off..off + len as usize)?;
        Some(f(bytes))
    })
}

#[cfg(test)]
pub(crate) fn write_key_for_test(ptr: u32, bytes: &[u8]) {
    KEY.with(|cell| cell.borrow_mut().write_for_test(ptr, bytes));
}

#[cfg(test)]
pub(crate) fn write_tag_for_test(ptr: u32, bytes: &[u8]) {
    TAG.with(|cell| cell.borrow_mut().write_for_test(ptr, bytes));
}

#[cfg(test)]
mod tests {
    use super::{
        reserve_key, reserve_tag, with_key, with_tag, write_key_for_test, write_tag_for_test,
        CAPACITY,
    };

    #[test]
    fn reserve_returns_a_nonzero_region() {
        let ptr = reserve_key(16);
        assert_ne!(ptr, 0, "a valid reservation is never the failure signal");
        assert_eq!(with_key(ptr, 16, |bytes| bytes.len()), Some(16));
    }

    #[test]
    fn growth_preserves_earlier_bytes() {
        let ptr = reserve_key(4);
        write_key_for_test(ptr, b"loom");
        let grown = reserve_key(64);
        assert_eq!(
            with_key(grown, 4, |bytes| bytes.to_vec()),
            Some(b"loom".to_vec())
        );
    }

    #[test]
    fn out_of_bounds_regions_are_rejected() {
        let ptr = reserve_key(8);
        assert_eq!(with_key(ptr + 1_000, 4, |_| ()), None);
        assert_eq!(with_key(0, 4, |_| ()), None, "the null zone is not data");
        assert_eq!(
            with_key(0, 0, |bytes| bytes.len()),
            Some(0),
            "empty is canonical"
        );
    }

    #[test]
    fn over_cap_reservation_fails() {
        assert_eq!(reserve_key(CAPACITY as u32 + 1), 0);
    }

    #[test]
    fn key_and_tag_regions_are_independent() {
        let key = reserve_key(4);
        let tag = reserve_tag(4);
        write_key_for_test(key, b"key!");
        write_tag_for_test(tag, b"tag!");
        assert_eq!(with_key(key, 4, |b| b.to_vec()), Some(b"key!".to_vec()));
        assert_eq!(with_tag(tag, 4, |b| b.to_vec()), Some(b"tag!".to_vec()));
    }
}
