use std::sync::Arc;

use super::StringColumn;
use crate::py_parse::{is_range_ascii, new_py_none, set_seq_item_unchecked};
use crate::py_util::{new_compact_ascii_str, new_field_str, new_py_str};
use pyo3::{ffi, prelude::*};

/// 2-way set-associative direct-mapped cache for short ASCII strings (`1..=7` bytes).
/// Packs `(bytes << 8) | len` into a single `u64` key so hits are a single integer
/// compare + `Py_INCREF` with zero arena memory or byte-slice comparisons.
pub(super) struct ShortAsciiCache {
    slots: Vec<(u64, *mut ffi::PyObject)>,
    mask: usize,
    shift: u32,
}

impl ShortAsciiCache {
    pub(super) fn new(num_slots: usize) -> Self {
        let cap = num_slots.max(64).next_power_of_two();
        let shift = 64 - cap.trailing_zeros();
        Self {
            slots: vec![(0, std::ptr::null_mut()); cap],
            mask: cap - 2,
            shift,
        }
    }

    #[inline(always)]
    fn pack_short(bytes: &[u8]) -> u64 {
        let len = bytes.len();
        let ptr = bytes.as_ptr();
        let raw = if len >= 4 {
            let lo = unsafe { ptr.cast::<u32>().read_unaligned() } as u64;
            let hi = unsafe { ptr.add(len - 4).cast::<u32>().read_unaligned() } as u64;
            lo | (hi << ((len - 4) * 8))
        } else if len >= 2 {
            let lo = unsafe { ptr.cast::<u16>().read_unaligned() } as u64;
            let hi = unsafe { *ptr.add(len - 1) } as u64;
            lo | (hi << ((len - 1) * 8))
        } else {
            u64::from(unsafe { *ptr })
        };
        (raw << 8) | (len as u64)
    }

    #[inline(always)]
    pub(super) fn get_or_insert(
        &mut self,
        py: Python<'_>,
        bytes: &[u8],
    ) -> PyResult<*mut ffi::PyObject> {
        let len = bytes.len();
        if len == 0 || len > 7 {
            return unsafe { new_compact_ascii_str(py, bytes) };
        }
        let key = Self::pack_short(bytes);
        let base = ((key.wrapping_mul(0x9e37_79b9_7f4a_7c15)) >> self.shift) as usize & self.mask;
        let s0 = unsafe { *self.slots.get_unchecked(base) };
        if s0.0 == key {
            unsafe { ffi::Py_INCREF(s0.1) };
            return Ok(s0.1);
        }
        let s1 = unsafe { *self.slots.get_unchecked(base + 1) };
        if s1.0 == key {
            unsafe { ffi::Py_INCREF(s1.1) };
            return Ok(s1.1);
        }
        let obj = unsafe { new_compact_ascii_str(py, bytes)? };
        let target = if s0.0 == 0 {
            base
        } else if s1.0 == 0 {
            base + 1
        } else {
            base
        };
        let slot = unsafe { self.slots.get_unchecked_mut(target) };
        if !slot.1.is_null() {
            unsafe { ffi::Py_DECREF(slot.1) };
        }
        unsafe { ffi::Py_INCREF(obj) };
        *slot = (key, obj);
        Ok(obj)
    }
}

impl Drop for ShortAsciiCache {
    fn drop(&mut self) {
        for &(_, obj) in &self.slots {
            if !obj.is_null() {
                unsafe { ffi::Py_DECREF(obj) };
            }
        }
    }
}

/// Pre-decoded UTF-8 strings prepared in parallel outside the GIL so GIL
/// materialization only performs `PyUnicode_New` + `memcpy`.
pub(super) struct PredecodedUtf8 {
    partition_offset: usize,
    meta: Vec<u64>,
    u8_buf: Vec<u8>,
    u16_buf: Vec<u16>,
    u32_buf: Vec<u32>,
    fallback: Vec<Vec<u8>>,
}

impl PredecodedUtf8 {
    const KIND_SHIFT: u32 = 61;
    const LEN_SHIFT: u32 = 32;
    const LEN_MASK: u64 = (1u64 << 29) - 1;
    const OFF_MASK: u64 = 0xffff_ffff;

    const KIND_NONE: u64 = 0;
    const KIND_ASCII: u64 = 1;
    const KIND_UCS1: u64 = 2;
    const KIND_UCS2: u64 = 3;
    const KIND_UCS4: u64 = 4;
    const KIND_FALLBACK: u64 = 5;
    const KIND_SOURCE_ASCII: u64 = 6;

    #[inline(always)]
    fn pack_meta(kind: u64, len: usize, off: usize) -> u64 {
        (kind << Self::KIND_SHIFT) | ((len as u64) << Self::LEN_SHIFT) | (off as u64)
    }

    fn with_capacity(rows: usize, partition_offset: usize) -> Self {
        Self {
            partition_offset,
            meta: Vec::with_capacity(rows),
            u8_buf: Vec::new(),
            u16_buf: Vec::new(),
            u32_buf: Vec::new(),
            fallback: Vec::new(),
        }
    }

    #[inline]
    fn push_opt(&mut self, value: Option<&[u8]>) {
        match value {
            None => self.meta.push(Self::pack_meta(Self::KIND_NONE, 0, 0)),
            Some(bytes) => self.push_bytes(bytes),
        }
    }

    #[inline]
    fn push_bytes(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            self.meta.push(Self::pack_meta(Self::KIND_ASCII, 0, 0));
            return;
        }
        if bytes.is_ascii() {
            let off = self.u8_buf.len();
            if off <= u32::MAX as usize && bytes.len() <= Self::LEN_MASK as usize {
                self.u8_buf.extend_from_slice(bytes);
                self.meta
                    .push(Self::pack_meta(Self::KIND_ASCII, bytes.len(), off));
                return;
            }
        } else {
            self.push_non_ascii(bytes);
            return;
        }
        let idx = self.fallback.len();
        self.fallback.push(bytes.to_vec());
        self.meta.push(Self::pack_meta(Self::KIND_FALLBACK, 0, idx));
    }

    #[inline]
    fn push_non_ascii(&mut self, bytes: &[u8]) {
        let start32 = self.u32_buf.len();
        if let Some((char_len, max_cp)) = crate::core::decode_utf8_to_u32(bytes, &mut self.u32_buf)
        {
            if char_len <= Self::LEN_MASK as usize {
                if max_cp > 0xFFFF {
                    if start32 <= u32::MAX as usize {
                        self.meta
                            .push(Self::pack_meta(Self::KIND_UCS4, char_len, start32));
                        return;
                    }
                } else if max_cp > 0xFF {
                    let off = self.u16_buf.len();
                    if off <= u32::MAX as usize {
                        self.u16_buf.reserve(char_len);
                        let mut d16 = unsafe { self.u16_buf.as_mut_ptr().add(off) };
                        for &cp in &self.u32_buf[start32..] {
                            unsafe {
                                d16.write(cp as u16);
                                d16 = d16.add(1);
                            }
                        }
                        unsafe { self.u16_buf.set_len(off + char_len) };
                        self.u32_buf.truncate(start32);
                        self.meta
                            .push(Self::pack_meta(Self::KIND_UCS2, char_len, off));
                        return;
                    }
                } else {
                    let off = self.u8_buf.len();
                    if off <= u32::MAX as usize {
                        self.u8_buf.reserve(char_len);
                        let mut d8 = unsafe { self.u8_buf.as_mut_ptr().add(off) };
                        for &cp in &self.u32_buf[start32..] {
                            unsafe {
                                d8.write(cp as u8);
                                d8 = d8.add(1);
                            }
                        }
                        unsafe { self.u8_buf.set_len(off + char_len) };
                        self.u32_buf.truncate(start32);
                        self.meta
                            .push(Self::pack_meta(Self::KIND_UCS1, char_len, off));
                        return;
                    }
                }
            }
            self.u32_buf.truncate(start32);
        }
        let idx = self.fallback.len();
        self.fallback.push(bytes.to_vec());
        self.meta.push(Self::pack_meta(Self::KIND_FALLBACK, 0, idx));
    }

    /// Pre-decode fields from `sf` + `spills` in parallel outside the GIL.
    /// Packs short ASCII fields contiguously into `u8_buf` for L2-resident GIL boxing
    /// instead of striding across large `mmap` pages.
    pub(super) fn from_source(
        sf: SourceFields,
        partition_bytes: &[u8],
        spills: &StringColumn,
    ) -> Self {
        let non_ascii_blocks = sf.partition.non_ascii_blocks.as_deref();
        let spills_ascii = spills.bytes.is_ascii();
        let mut out = Self::with_capacity(sf.codes.len(), sf.partition.offset);
        if !spills.bytes.is_empty() {
            out.u32_buf.reserve(spills.bytes.len() / 2);
        } else {
            out.u8_buf.reserve(sf.codes.len().saturating_mul(12));
        }
        let mut end = 0usize;
        let mut wide = sf.wide.into_iter();
        let mut spills_iter = spills.values();
        for code in sf.codes {
            match code {
                SourceFields::MISSING => out.push_opt(None),
                SourceFields::SPILL => {
                    let b = spills_iter.next().unwrap().unwrap();
                    if spills_ascii {
                        let off = out.u8_buf.len();
                        if off <= u32::MAX as usize && b.len() <= Self::LEN_MASK as usize {
                            out.u8_buf.extend_from_slice(b);
                            out.meta
                                .push(Self::pack_meta(Self::KIND_ASCII, b.len(), off));
                        } else {
                            out.push_bytes(b);
                        }
                    } else {
                        out.push_bytes(b);
                    }
                }
                _ => {
                    let (start, length) = if code == SourceFields::WIDE {
                        wide.next().unwrap()
                    } else {
                        (
                            end + (code as usize & SourceFields::DELTA_MASK),
                            (code >> 24) as usize,
                        )
                    };
                    end = start + length;
                    if length == 0 {
                        out.meta.push(Self::pack_meta(Self::KIND_ASCII, 0, 0));
                    } else if non_ascii_blocks.is_some_and(|bits| is_range_ascii(bits, start, end))
                    {
                        let off = out.u8_buf.len();
                        if off <= u32::MAX as usize && length <= Self::LEN_MASK as usize {
                            out.u8_buf.extend_from_slice(&partition_bytes[start..end]);
                            out.meta
                                .push(Self::pack_meta(Self::KIND_ASCII, length, off));
                        } else {
                            out.push_bytes(&partition_bytes[start..end]);
                        }
                    } else {
                        out.push_bytes(&partition_bytes[start..end]);
                    }
                }
            }
        }
        out
    }

    pub(super) fn from_encoder(enc: StringEncoder, spills: &StringColumn) -> Self {
        let mut keys: Vec<Option<Box<[u8]>>> = vec![None; enc.dictionary.len()];
        for (key, code) in enc.dictionary {
            keys[usize::from(code) - 1] = Some(key);
        }
        let mut out = Self::with_capacity(enc.codes.len(), 0);
        if !spills.bytes.is_empty() {
            out.u32_buf.reserve(spills.bytes.len() / 2);
        }
        let mut spills_iter = spills.values();
        for code in enc.codes {
            if code == 0 {
                out.push_opt(None);
            } else if code == SPILL {
                out.push_bytes(spills_iter.next().unwrap().unwrap());
            } else {
                let bytes = keys[usize::from(code) - 1].as_deref().unwrap();
                out.push_bytes(bytes);
            }
        }
        out
    }

    pub(super) fn from_string_column(sc: &StringColumn) -> Self {
        let mut out = Self::with_capacity(sc.ends.len(), 0);
        for value in sc.values() {
            out.push_opt(value);
        }
        out
    }

    pub(super) fn len(&self) -> usize {
        self.meta.len()
    }

    fn fill(
        self,
        py: Python<'_>,
        seq: &Bound<'_, PyAny>,
        index: usize,
        source: &[u8],
        frozen: bool,
    ) -> PyResult<usize> {
        if frozen {
            self.fill_inner::<true>(py, seq.as_ptr(), index, source)
        } else {
            self.fill_inner::<false>(py, seq.as_ptr(), index, source)
        }
    }

    fn fill_inner<const FROZEN: bool>(
        self,
        py: Python<'_>,
        seq_ptr: *mut ffi::PyObject,
        mut index: usize,
        source: &[u8],
    ) -> PyResult<usize> {
        let src_base = self.partition_offset;
        for entry in self.meta {
            let kind = entry >> Self::KIND_SHIFT;
            let len = ((entry >> Self::LEN_SHIFT) & Self::LEN_MASK) as usize;
            let off = (entry & Self::OFF_MASK) as usize;
            let obj = match kind {
                Self::KIND_NONE => new_py_none(py),
                Self::KIND_ASCII => unsafe {
                    new_compact_ascii_str(py, self.u8_buf.get_unchecked(off..off + len))?
                },
                Self::KIND_SOURCE_ASCII => unsafe {
                    new_compact_ascii_str(
                        py,
                        source.get_unchecked(src_base + off..src_base + off + len),
                    )?
                },
                Self::KIND_UCS1 => unsafe {
                    let obj = ffi::PyUnicode_New(len as ffi::Py_ssize_t, 255);
                    if obj.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    std::ptr::copy_nonoverlapping(
                        self.u8_buf.as_ptr().add(off),
                        ffi::PyUnicode_1BYTE_DATA(obj),
                        len,
                    );
                    obj
                },
                Self::KIND_UCS2 => unsafe {
                    let obj = ffi::PyUnicode_New(len as ffi::Py_ssize_t, 0xFFFF);
                    if obj.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    std::ptr::copy_nonoverlapping(
                        self.u16_buf.as_ptr().add(off),
                        ffi::PyUnicode_2BYTE_DATA(obj),
                        len,
                    );
                    obj
                },
                Self::KIND_UCS4 => unsafe {
                    let obj = ffi::PyUnicode_New(len as ffi::Py_ssize_t, 0x10_FFFF);
                    if obj.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    std::ptr::copy_nonoverlapping(
                        self.u32_buf.as_ptr().add(off),
                        ffi::PyUnicode_4BYTE_DATA(obj),
                        len,
                    );
                    obj
                },
                _ => unsafe { new_py_str(py, &self.fallback[off])? },
            };
            unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
            index += 1;
        }
        Ok(index)
    }
}

/// A worker either encodes repeated values, borrows fields from its immutable input,
/// or holds pre-decoded UTF-8 buffers ready for fast GIL materialization.
pub(super) enum WorkerStrings {
    Repeated(StringEncoder),
    Small(StringEncoder),
    Source(SourceFields),
    Predecoded(PredecodedUtf8),
}

impl WorkerStrings {
    pub(super) fn new(rows: usize, distinct: Option<usize>, partition: &SourcePartition) -> Self {
        match distinct {
            Some(n) if n <= 16 => Self::Small(StringEncoder::new(rows, n)),
            Some(n) => Self::Repeated(StringEncoder::new(rows, n)),
            None => Self::Source(SourceFields::new(rows, partition.clone())),
        }
    }

    pub(super) fn push(&mut self, bytes: &[u8]) -> bool {
        match self {
            Self::Repeated(s) => s.push::<false>(bytes),
            Self::Small(s) => s.push::<true>(bytes),
            Self::Source(s) => s.push(bytes),
            Self::Predecoded(_) => unreachable!("Predecoded is constructed after scanning"),
        }
    }

    pub(super) fn push_none(&mut self) {
        match self {
            Self::Small(s) | Self::Repeated(s) => s.push_none(),
            Self::Source(s) => s.push_none(),
            Self::Predecoded(_) => unreachable!("Predecoded is constructed after scanning"),
        }
    }

    pub(super) fn len(&self) -> usize {
        match self {
            Self::Small(s) | Self::Repeated(s) => s.codes.len(),
            Self::Source(s) => s.codes.len(),
            Self::Predecoded(p) => p.len(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn fill(
        self,
        py: Python<'_>,
        seq: &Bound<'_, PyAny>,
        index: usize,
        source: &[u8],
        spills: &StringColumn,
        frozen: bool,
        short_cache: Option<&mut ShortAsciiCache>,
    ) -> PyResult<usize> {
        match self {
            Self::Small(s) | Self::Repeated(s) => s.fill(py, seq, index, spills, frozen),
            Self::Source(s) => s.fill(py, seq, index, source, spills, frozen, short_cache),
            Self::Predecoded(p) => p.fill(py, seq, index, source, frozen),
        }
    }
}

#[derive(Clone)]
pub(super) struct SourcePartition {
    pub(super) address: usize,
    pub(super) offset: usize,
    pub(super) length: usize,
    pub(super) ascii: bool,
    pub(super) non_ascii_blocks: Option<Arc<[u64]>>,
}

pub(super) struct SourceFields {
    partition: SourcePartition,
    previous_end: usize,
    codes: Vec<u32>,
    wide: Vec<(usize, usize)>,
}

impl SourceFields {
    const DELTA_MASK: usize = 0x00ff_ffff;
    const WIDE: u32 = 0xff00_0000;
    const SPILL: u32 = 0xff00_0001;
    const MISSING: u32 = 0xff00_0002;

    fn new(rows: usize, partition: SourcePartition) -> Self {
        Self {
            partition,
            previous_end: 0,
            codes: Vec::with_capacity(rows),
            wide: Vec::new(),
        }
    }

    pub(super) fn is_ascii(&self) -> bool {
        self.partition.ascii
    }

    fn push(&mut self, field: &[u8]) -> bool {
        if field.is_empty() {
            self.codes.push(0);
            return true;
        }
        let start = (field.as_ptr() as usize).wrapping_sub(self.partition.address);
        let length = field.len();
        // Unescaped scratch buffers belong to another allocation. The scanner
        // emits direct fields in source order, so they always start at or after
        // the previous source end and lie entirely inside this partition.
        if start > self.partition.length || length > self.partition.length - start {
            self.codes.push(Self::SPILL);
            return false;
        }
        let delta = start.wrapping_sub(self.previous_end);
        self.previous_end = start + length;
        if length < 255 && delta <= Self::DELTA_MASK {
            self.codes.push((length as u32) << 24 | delta as u32);
        } else {
            self.codes.push(Self::WIDE);
            self.wide.push((start, length));
        }
        true
    }

    fn push_none(&mut self) {
        self.codes.push(Self::MISSING);
    }

    /// Sample up to `max_samples` contiguous short fields from the start of this
    /// partition in O(`max_samples`) time (never walks the full partition).
    pub(super) fn sample_short_ascii<'a>(
        &self,
        source: &'a [u8],
        spills: &'a StringColumn,
        max_samples: usize,
        mut visit: impl FnMut(&'a [u8]),
    ) -> bool {
        if !self.partition.ascii {
            return false;
        }
        let n = self.codes.len().min(max_samples);
        if n == 0 {
            return true;
        }
        let bytes = &source[self.partition.offset..self.partition.offset + self.partition.length];
        let mut end = 0usize;
        let mut wide_idx = 0usize;
        let mut spill_start = 0usize;
        let mut spill_idx = 0usize;
        for &code in &self.codes[..n] {
            let slice_opt = match code {
                Self::MISSING => None,
                Self::SPILL => {
                    let send = spills.ends[spill_idx];
                    spill_idx += 1;
                    let s = &spills.bytes[spill_start..send];
                    spill_start = send;
                    Some(s)
                }
                _ => {
                    let (start, length) = if code == Self::WIDE {
                        let w = self.wide[wide_idx];
                        wide_idx += 1;
                        w
                    } else {
                        (
                            end + (code as usize & Self::DELTA_MASK),
                            (code >> 24) as usize,
                        )
                    };
                    end = start + length;
                    Some(&bytes[start..end])
                }
            };
            if let Some(slice) = slice_opt {
                if slice.len() > 7 {
                    return false;
                }
                visit(slice);
            }
        }
        true
    }

    #[allow(clippy::too_many_arguments)]
    fn fill(
        self,
        py: Python<'_>,
        seq: &Bound<'_, PyAny>,
        index: usize,
        source: &[u8],
        spills: &StringColumn,
        frozen: bool,
        short_cache: Option<&mut ShortAsciiCache>,
    ) -> PyResult<usize> {
        if let Some(cache) = short_cache
            && self.partition.ascii
        {
            return if frozen {
                self.fill_ascii_cached::<true>(py, seq.as_ptr(), index, source, spills, cache)
            } else {
                self.fill_ascii_cached::<false>(py, seq.as_ptr(), index, source, spills, cache)
            };
        }
        if self.partition.ascii {
            return if frozen {
                self.fill_ascii::<true>(py, seq.as_ptr(), index, source, spills)
            } else {
                self.fill_ascii::<false>(py, seq.as_ptr(), index, source, spills)
            };
        }
        if frozen {
            self.fill_general::<true>(py, seq.as_ptr(), index, source, spills)
        } else {
            self.fill_general::<false>(py, seq.as_ptr(), index, source, spills)
        }
    }

    fn fill_ascii<const FROZEN: bool>(
        self,
        py: Python<'_>,
        seq_ptr: *mut ffi::PyObject,
        mut index: usize,
        source: &[u8],
        spills: &StringColumn,
    ) -> PyResult<usize> {
        // Fast path: every cell in this partition spilled (e.g. heavy quote-unescaping).
        // Iterate `spills` directly without touching `self.codes`.
        if spills.ends.len() == self.codes.len() {
            let mut start = 0usize;
            let raw = spills.bytes.as_slice();
            for &end in &spills.ends {
                let obj = if end == usize::MAX {
                    new_py_none(py)
                } else {
                    let slice = unsafe { raw.get_unchecked(start..end) };
                    start = end;
                    unsafe { new_compact_ascii_str(py, slice)? }
                };
                unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
                index += 1;
            }
            return Ok(index);
        }

        let part = self.partition;
        let bytes = &source[part.offset..part.offset + part.length];
        let mut end = 0usize;
        let mut wide = self.wide.into_iter();
        let mut spills_iter = spills.values();
        for code in self.codes {
            let obj = match code {
                Self::MISSING => new_py_none(py),
                Self::SPILL => unsafe {
                    new_compact_ascii_str(py, spills_iter.next().unwrap().unwrap())?
                },
                _ => {
                    let (start, length) = if code == Self::WIDE {
                        wide.next().unwrap()
                    } else {
                        (
                            end + (code as usize & Self::DELTA_MASK),
                            (code >> 24) as usize,
                        )
                    };
                    end = start + length;
                    unsafe { new_compact_ascii_str(py, bytes.get_unchecked(start..end))? }
                }
            };
            unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
            index += 1;
        }
        Ok(index)
    }

    fn fill_ascii_cached<const FROZEN: bool>(
        self,
        py: Python<'_>,
        seq_ptr: *mut ffi::PyObject,
        mut index: usize,
        source: &[u8],
        spills: &StringColumn,
        cache: &mut ShortAsciiCache,
    ) -> PyResult<usize> {
        let part = self.partition;
        let bytes = &source[part.offset..part.offset + part.length];
        if spills.ends.is_empty() && self.wide.is_empty() {
            let mut end = 0usize;
            for code in self.codes {
                let obj = if code == Self::MISSING {
                    new_py_none(py)
                } else {
                    let start = end + (code as usize & Self::DELTA_MASK);
                    let length = (code >> 24) as usize;
                    end = start + length;
                    cache.get_or_insert(py, unsafe { bytes.get_unchecked(start..end) })?
                };
                unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
                index += 1;
            }
            return Ok(index);
        }
        let mut end = 0usize;
        let mut wide = self.wide.into_iter();
        let mut spills_iter = spills.values();
        for code in self.codes {
            let obj = match code {
                Self::MISSING => new_py_none(py),
                Self::SPILL => cache.get_or_insert(py, spills_iter.next().unwrap().unwrap())?,
                _ => {
                    let (start, length) = if code == Self::WIDE {
                        wide.next().unwrap()
                    } else {
                        (
                            end + (code as usize & Self::DELTA_MASK),
                            (code >> 24) as usize,
                        )
                    };
                    end = start + length;
                    cache.get_or_insert(py, unsafe { bytes.get_unchecked(start..end) })?
                }
            };
            unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
            index += 1;
        }
        Ok(index)
    }

    fn fill_general<const FROZEN: bool>(
        self,
        py: Python<'_>,
        seq_ptr: *mut ffi::PyObject,
        mut index: usize,
        source: &[u8],
        spills: &StringColumn,
    ) -> PyResult<usize> {
        let part = self.partition;
        let bytes = &source[part.offset..part.offset + part.length];
        let non_ascii = part.non_ascii_blocks.as_deref();
        let mut end = 0usize;
        let mut wide = self.wide.into_iter();
        let mut spills_iter = spills.values();
        for code in self.codes {
            let obj = match code {
                Self::MISSING => new_py_none(py),
                Self::SPILL => unsafe {
                    new_field_str(py, spills_iter.next().unwrap().unwrap(), false)?
                },
                _ => {
                    let (start, length) = if code == Self::WIDE {
                        wide.next().unwrap()
                    } else {
                        (
                            end + (code as usize & Self::DELTA_MASK),
                            (code >> 24) as usize,
                        )
                    };
                    end = start + length;
                    if non_ascii.is_some_and(|bits| is_range_ascii(bits, start, end)) {
                        unsafe { new_compact_ascii_str(py, bytes.get_unchecked(start..end))? }
                    } else {
                        unsafe { new_field_str(py, bytes.get_unchecked(start..end), false)? }
                    }
                }
            };
            unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
            index += 1;
        }
        Ok(index)
    }
}

// Zero is missing. SPILL consumes the next value from the ordinary byte arena.
// Other codes name dictionary entries in their first-observed order.
const SPILL: u16 = u16::MAX;

// Two overlapping loads and the length describe every byte of a short spelling.
// A slot collision falls through to the regular equality-checked dictionary.
#[derive(Default, Clone, Copy)]
struct ShortSpelling {
    head: u64,
    tail: u64,
    length: u16,
    code: u16,
}

#[inline]
fn short_words(bytes: &[u8]) -> (u64, u64) {
    let n = bytes.len();
    match n {
        8.. => (
            u64::from_le_bytes(bytes[..8].try_into().unwrap()),
            u64::from_le_bytes(bytes[n - 8..].try_into().unwrap()),
        ),
        4..=7 => (
            u64::from(u32::from_le_bytes(bytes[..4].try_into().unwrap())),
            u64::from(u32::from_le_bytes(bytes[n - 4..].try_into().unwrap())),
        ),
        1..=3 => (
            u64::from(bytes[0]) << 16 | u64::from(bytes[n / 2]) << 8 | u64::from(bytes[n - 1]),
            0,
        ),
        _ => (0, 0),
    }
}

pub(super) struct StringEncoder {
    codes: Vec<u16>,
    dictionary: std::collections::HashMap<Box<[u8]>, u16>,
    misses: u8,
    hits: u32,
    short: Vec<ShortSpelling>,
}

impl StringEncoder {
    fn new(rows: usize, distinct: usize) -> Self {
        Self {
            codes: Vec::with_capacity(rows),
            dictionary: std::collections::HashMap::with_capacity(distinct),
            misses: 0,
            hits: 0,
            short: if distinct <= 16 {
                vec![ShortSpelling::default(); (distinct * 16).clamp(64, 256).next_power_of_two()]
            } else {
                Vec::new()
            },
        }
    }

    #[inline]
    pub(super) fn bailed_out(&self) -> bool {
        self.misses >= 64
    }

    // A false return tells the collector to append this cell to its spill arena.
    fn push<const SMALL: bool>(&mut self, bytes: &[u8]) -> bool {
        let mut code = SPILL;
        if self.misses < 64 && bytes.len() <= 256 {
            let probe = if SMALL && bytes.len() <= 16 {
                let (head, tail) = short_words(bytes);
                let hash = (head ^ tail.rotate_left(27)).wrapping_mul(0xa076_1d64_78bd_642f);
                let index = (hash >> 32) as usize & (self.short.len() - 1);
                let slot = self.short[index];
                if slot.code != 0
                    && slot.length == bytes.len() as u16
                    && slot.head == head
                    && slot.tail == tail
                {
                    self.misses = 0;
                    self.hits = self.hits.saturating_add(1);
                    self.codes.push(slot.code);
                    return true;
                }
                Some((index, head, tail))
            } else {
                None
            };
            if let Some(&id) = self.dictionary.get(bytes) {
                self.misses = 0;
                self.hits = self.hits.saturating_add(1);
                code = id;
            } else if self.dictionary.len() < 2048 {
                if self.dictionary.len() >= 64 && self.hits < 16 {
                    // Late cardinality drift (e.g. prefix was repeated, tail is unique):
                    // stop allocating dictionary entries and spill directly.
                    self.misses = 64;
                } else {
                    code = self.dictionary.len() as u16 + 1;
                    self.dictionary.insert(bytes.into(), code);
                }
            } else {
                self.misses += 1;
            }
            if let Some((index, head, tail)) = probe
                && code != SPILL
            {
                self.short[index] = ShortSpelling {
                    head,
                    tail,
                    length: bytes.len() as u16,
                    code,
                };
            }
        }
        self.codes.push(code);
        code != SPILL
    }

    fn push_none(&mut self) {
        self.codes.push(0);
    }

    fn fill(
        self,
        py: Python<'_>,
        seq: &Bound<'_, PyAny>,
        index: usize,
        spills: &StringColumn,
        frozen: bool,
    ) -> PyResult<usize> {
        if frozen {
            self.fill_inner::<true>(py, seq.as_ptr(), index, spills)
        } else {
            self.fill_inner::<false>(py, seq.as_ptr(), index, spills)
        }
    }

    fn fill_inner<const FROZEN: bool>(
        self,
        py: Python<'_>,
        seq_ptr: *mut ffi::PyObject,
        mut index: usize,
        spills: &StringColumn,
    ) -> PyResult<usize> {
        let mut keys = vec![None; self.dictionary.len()];
        for (key, code) in self.dictionary {
            keys[usize::from(code) - 1] = Some(key);
        }
        if spills.ends.is_empty() {
            // No spills: dictionary codes 1..=len were encountered in exact order,
            // so eager decoding preserves first-error order and enables a branchless loop.
            let mut pool: Vec<Bound<'_, PyAny>> = Vec::with_capacity(keys.len() + 1);
            let mut ptrs: Vec<*mut ffi::PyObject> = Vec::with_capacity(keys.len() + 1);
            let none = py.None().into_bound(py);
            ptrs.push(none.as_ptr());
            pool.push(none);
            for key in &keys {
                let bytes = key.as_deref().unwrap();
                let obj = unsafe { new_field_str(py, bytes, false)? };
                ptrs.push(obj);
                pool.push(unsafe { Bound::from_owned_ptr(py, obj) });
            }
            for code in self.codes {
                let ptr = unsafe { *ptrs.get_unchecked(usize::from(code)) };
                unsafe {
                    ffi::Py_INCREF(ptr);
                    set_seq_item_unchecked(seq_ptr, index, ptr, FROZEN);
                }
                index += 1;
            }
            return Ok(index);
        }
        let mut pool = Vec::with_capacity(keys.len() + 1);
        pool.push(py.None().into_bound(py));
        let ascii = spills.bytes.len() >= 4096 && spills.bytes.is_ascii();
        let mut raw = spills.values();
        for code in self.codes {
            let obj = if code == SPILL {
                let bytes = raw.next().flatten().unwrap();
                unsafe { new_field_str(py, bytes, ascii)? }
            } else {
                let id = usize::from(code);
                // Decode entries only when encountered, so an earlier invalid
                // spilled value wins even if a later dictionary key is invalid.
                if id == pool.len() {
                    let bytes = keys[id - 1].as_deref().unwrap();
                    let obj = unsafe { new_py_str(py, bytes)? };
                    pool.push(unsafe { Bound::from_owned_ptr(py, obj) });
                }
                pool[id].clone().into_ptr()
            };
            unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
            index += 1;
        }
        Ok(index)
    }
}
