use pyo3::{ffi, prelude::*};

use crate::py_parse::py_from_borrowed_ptr;
use crate::py_util::{new_compact_ascii_str, new_field_str};

const INITIAL_CACHE_SLOTS: usize = 64;
const CACHE_SLOTS: usize = 8192;
const CACHE_PROBE_EARLY_ROWS: u16 = 256;
const CACHE_PROBE_ROWS: u16 = 1024;

#[derive(Default)]
struct CacheSlot {
    off: u32,
    len: u16,
    tag: u16,
    value: Option<Py<PyAny>>,
}

/// Insert-only, 2-way cache-line-aligned flat-arena per-column string cache.
/// Starts tiny (64 slots = 1 KB) to stay L1d-resident on low-cardinality columns,
/// grows up to 8192 slots if needed, and drops early if hit rate is too low.
pub(super) struct ArenaStringCache {
    slots: Vec<CacheSlot>,
    arena: Vec<u8>,
    seen: u16,
    hits: u16,
    occupied: u16,
    disabled: bool,
}

impl ArenaStringCache {
    pub(super) fn probing() -> Self {
        Self {
            slots: Vec::new(),
            arena: Vec::new(),
            seen: 0,
            hits: 0,
            occupied: 0,
            disabled: false,
        }
    }

    #[inline(always)]
    pub(super) fn hash_key(bytes: &[u8]) -> u64 {
        let len = bytes.len();
        let ptr = bytes.as_ptr();
        let mut h = (len as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        if len >= 8 {
            let head = unsafe { ptr.cast::<u64>().read_unaligned() };
            let tail = unsafe { ptr.add(len - 8).cast::<u64>().read_unaligned() };
            h ^= head ^ tail.rotate_left(23);
        } else if len >= 4 {
            let head = unsafe { ptr.cast::<u32>().read_unaligned() } as u64;
            let tail = unsafe { ptr.add(len - 4).cast::<u32>().read_unaligned() } as u64;
            h ^= head ^ (tail << 32);
        } else {
            h ^= unsafe {
                (*ptr as u64)
                    | ((*ptr.add(len >> 1) as u64) << 8)
                    | ((*ptr.add(len - 1) as u64) << 16)
            };
        }
        h.wrapping_mul(0xbf58_476d_1ce4_e5b9)
    }

    #[inline(always)]
    pub(super) unsafe fn bytes_eq(a: *const u8, b: *const u8, len: usize) -> bool {
        if len >= 8 {
            if len <= 16 {
                let ha = unsafe { a.cast::<u64>().read_unaligned() };
                let hb = unsafe { b.cast::<u64>().read_unaligned() };
                let ta = unsafe { a.add(len - 8).cast::<u64>().read_unaligned() };
                let tb = unsafe { b.add(len - 8).cast::<u64>().read_unaligned() };
                return ha == hb && ta == tb;
            }
            return unsafe {
                std::slice::from_raw_parts(a, len) == std::slice::from_raw_parts(b, len)
            };
        }
        if len >= 4 {
            let ha = unsafe { a.cast::<u32>().read_unaligned() };
            let hb = unsafe { b.cast::<u32>().read_unaligned() };
            let ta = unsafe { a.add(len - 4).cast::<u32>().read_unaligned() };
            let tb = unsafe { b.add(len - 4).cast::<u32>().read_unaligned() };
            return ha == hb && ta == tb;
        }
        // Only caches `len >= 2`.
        let ha = unsafe { a.cast::<u16>().read_unaligned() };
        let hb = unsafe { b.cast::<u16>().read_unaligned() };
        let ta = unsafe { *a.add(len - 1) };
        let tb = unsafe { *b.add(len - 1) };
        ha == hb && ta == tb
    }

    #[cold]
    fn grow_slots(&mut self) {
        let new_cap = match self.slots.len() {
            64 => 512,
            512 => 8192,
            _ => return,
        };
        let mut new_slots = Vec::new();
        new_slots.resize_with(new_cap, CacheSlot::default);
        let mask = new_cap - 2;
        for slot in self.slots.drain(..) {
            if slot.value.is_some() {
                let off = slot.off as usize;
                let len = slot.len as usize;
                let hash = Self::hash_key(&self.arena[off..off + len]);
                let base = ((hash >> 51) as usize) & mask;
                for idx in [base, base + 1] {
                    if new_slots[idx].value.is_none() {
                        new_slots[idx] = slot;
                        break;
                    }
                }
            }
        }
        self.slots = new_slots;
    }

    /// Returns `(ptr, owned, just_disabled)`.
    #[inline(always)]
    pub(super) fn decode_maybe_borrowed<const ASCII: bool>(
        &mut self,
        py: Python<'_>,
        bytes: &[u8],
    ) -> PyResult<(*mut ffi::PyObject, bool, bool)> {
        let len = bytes.len();
        if self.disabled || !(2..=256).contains(&len) {
            let ptr = if ASCII {
                unsafe { new_compact_ascii_str(py, bytes)? }
            } else {
                unsafe { new_field_str(py, bytes, false)? }
            };
            return Ok((ptr, true, self.disabled));
        }
        if self.slots.is_empty() {
            self.slots
                .resize_with(INITIAL_CACHE_SLOTS, CacheSlot::default);
            self.arena.reserve(1024);
        }
        // 2-way probe within the same 32-byte half-cache-line (2 x 16B slots).
        let hash = Self::hash_key(bytes);
        let mask = self.slots.len() - 2;
        let base = ((hash >> 51) as usize) & mask;
        let tag = (hash >> 35) as u16;
        let len16 = len as u16;
        let mut empty_idx: Option<usize> = None;
        for idx in [base, base + 1] {
            let slot = unsafe { self.slots.get_unchecked(idx) };
            if let Some(ref cached) = slot.value {
                if slot.len == len16 && slot.tag == tag {
                    let off = slot.off as usize;
                    if unsafe { Self::bytes_eq(self.arena.as_ptr().add(off), bytes.as_ptr(), len) }
                    {
                        if self.seen < CACHE_PROBE_ROWS {
                            self.seen += 1;
                            self.hits += 1;
                        }
                        return Ok((cached.as_ptr(), false, false));
                    }
                }
            } else if empty_idx.is_none() {
                empty_idx = Some(idx);
            }
        }

        let value = if ASCII {
            unsafe { new_compact_ascii_str(py, bytes)? }
        } else {
            unsafe { new_field_str(py, bytes, false)? }
        };
        if self.seen < CACHE_PROBE_ROWS {
            self.seen += 1;
            if (self.seen == CACHE_PROBE_EARLY_ROWS && self.hits < 12)
                || (self.seen == CACHE_PROBE_ROWS && self.hits < 96)
            {
                self.disabled = true;
                self.slots = Vec::new();
                self.arena = Vec::new();
                return Ok((value, true, true));
            }
        }
        if let Some(idx) = empty_idx
            && self.arena.len() + len <= u32::MAX as usize
        {
            let slot = unsafe { self.slots.get_unchecked_mut(idx) };
            slot.off = self.arena.len() as u32;
            slot.len = len16;
            slot.tag = tag;
            self.arena.extend_from_slice(bytes);
            slot.value = Some(unsafe { py_from_borrowed_ptr(py, value) });
            self.occupied += 1;
            if usize::from(self.occupied) * 2 > self.slots.len() && self.slots.len() < CACHE_SLOTS {
                self.grow_slots();
            }
        } else if empty_idx.is_none() && self.slots.len() < CACHE_SLOTS {
            self.grow_slots();
            let mask = self.slots.len() - 2;
            let base = ((hash >> 51) as usize) & mask;
            for idx in [base, base + 1] {
                if self.slots[idx].value.is_none() && self.arena.len() + len <= u32::MAX as usize {
                    let slot = unsafe { self.slots.get_unchecked_mut(idx) };
                    slot.off = self.arena.len() as u32;
                    slot.len = len16;
                    slot.tag = tag;
                    self.arena.extend_from_slice(bytes);
                    slot.value = Some(unsafe { py_from_borrowed_ptr(py, value) });
                    self.occupied += 1;
                    break;
                }
            }
        }
        Ok((value, true, false))
    }

    #[inline(always)]
    pub(super) fn decode<const ASCII: bool>(
        &mut self,
        py: Python<'_>,
        bytes: &[u8],
    ) -> PyResult<(*mut ffi::PyObject, bool)> {
        let (ptr, owned, just_disabled) = self.decode_maybe_borrowed::<ASCII>(py, bytes)?;
        if !owned {
            unsafe { ffi::Py_INCREF(ptr) };
        }
        Ok((ptr, just_disabled))
    }
}

#[inline]
pub(super) fn field_bucket(bytes: &[u8]) -> usize {
    let len = bytes.len();
    len * 13
        + usize::from(bytes[0]) * 7
        + usize::from(bytes[len / 2]) * 3
        + usize::from(bytes[len - 1])
}

// This sample selects a row builder, so quoted delimiters or a partial final field
// can only affect the estimated repeat rate. The actual parser always scans from byte zero.
pub(super) fn sample_has_repeated_fields(data: &[u8], delim: u8) -> bool {
    let mut slots = [None; 256];
    let (mut fields, mut repeats) = (0, 0);
    for line in data[..data.len().min(16_384)].split(|ch| matches!(ch, b'\r' | b'\n')) {
        for (col, field) in line.split(|&ch| ch == delim).take(128).enumerate() {
            if (2..=512).contains(&field.len()) {
                let slot = &mut slots[(field_bucket(field) + col * 37) & 255];
                let candidate = (col, field);
                if *slot == Some(candidate) {
                    repeats += 1;
                }
                *slot = Some(candidate);
                fields += 1;
            }
        }
    }
    repeats >= 8 && repeats * 8 >= fields
}

struct CachedField {
    bytes: Box<[u8]>,
    value: Py<PyAny>,
}

// A small per-column dictionary avoids repeated Unicode decoding and allocation for
// categorical fields. Distinct values exhaust the miss budget and disable the probe.
pub(super) struct StringColumnCache {
    entries: Vec<Option<CachedField>>,
    misses_left: u8,
}

impl StringColumnCache {
    pub(super) fn probing() -> Self {
        Self {
            entries: Vec::new(),
            misses_left: 16,
        }
    }

    #[inline]
    pub(super) fn decode(
        &mut self,
        py: Python<'_>,
        bytes: &[u8],
        source_is_ascii: bool,
    ) -> PyResult<*mut ffi::PyObject> {
        if self.misses_left == 0 || !(2..=512).contains(&bytes.len()) {
            return unsafe { new_field_str(py, bytes, source_is_ascii) };
        }
        if self.entries.is_empty() {
            // Prose columns can have more distinct values than categorical labels.
            self.entries
                .resize_with(if bytes.len() >= 48 { 256 } else { 32 }, || None);
        }
        let large = self.entries.len() == 256;
        let slot = if large && bytes.len() >= 32 {
            let n = bytes.len();
            let word = |i: usize| u64::from_le_bytes(bytes[i..i + 8].try_into().unwrap());
            let fingerprint = word(0)
                ^ word(n / 8).rotate_left(13)
                ^ word(n / 4).rotate_left(31)
                ^ word(n - 8).rotate_left(49)
                ^ n as u64;
            (fingerprint.wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 56) as usize
        } else {
            field_bucket(bytes) & (self.entries.len() - 1)
        };
        let entry = &mut self.entries[slot];
        if let Some(field) = entry
            && field.bytes.as_ref() == bytes
        {
            self.misses_left = self.misses_left.saturating_add(3).min(32);
            return Ok(field.value.clone_ref(py).into_ptr());
        }

        let value = unsafe { new_field_str(py, bytes, source_is_ascii)? };
        if !large || entry.is_some() {
            self.misses_left -= 1;
        }
        if self.misses_left == 0 {
            self.entries.clear();
        } else if entry.is_none() {
            *entry = Some(CachedField {
                bytes: bytes.into(),
                value: unsafe { py_from_borrowed_ptr(py, value) },
            });
        }
        Ok(value)
    }
}
