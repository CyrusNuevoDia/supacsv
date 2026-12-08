//! Parallel direct-to-`PyUnicode` / `PyBytes` / `File` encoder for `py_encode`.
//!
//! On classic CPython 3.12–3.15 GIL builds, while the caller holds the GIL and
//! executes no Python C APIs, persistent worker threads safely read immutable
//! CPython object payloads (`PyList`, `PyTuple`, dense `PyDict`/PEP 814
//! `frozendict`, compact PEP 393 `PyUnicode`, 1–2 digit `PyLong`, `PyFloat`,
//! `PyBool`, `None`, and zero-copy `PyBuffer<f64|i64>` columns):
//!
//! 1. Pass 1 (parallel): compute each chunk's exact output code-point length,
//!    maximum PEP 393 character kind (`ASCII`, `Latin-1`, `UCS-2`, `UCS-4`),
//!    and `has_quotes` flag, while warming a per-worker L1 `WorkerFloatCache`.
//! 2. Allocate a single exact-size `PyUnicode_New(total_chars, maxchar)` or
//!    `PyBytes_FromStringAndSize(NULL, total_bytes)`.
//! 3. Pass 2 (parallel): encode each chunk directly into its disjoint slice,
//!    reusing Pass 1's `WorkerFloatCache`, eliding quote scans when
//!    `!has_quotes`, and using NEON/SSE2 widening for UCS-2/UCS-4.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::ptr;
use std::slice;
use std::sync::OnceLock;

use pyo3::buffer::PyBuffer;
use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::types::{PyList, PySequence, PyString, PyTuple};

use crate::core::float_fmt;
use crate::core::float_slot;
use crate::core::pool::run_mut_slice;
use crate::py_util::py_from_owned_ptr;
use crate::py_writer::dict::dense;

use super::{
    EncodeHeader, EncodeLayout, MappingKind, is_valid_columnar_vector, parse_encode_header,
    parse_encode_layout,
};

pub(super) type Object = *mut ffi::PyObject;

pub(super) const MIN_PARALLEL_ROWS: usize = 512;
const MIN_ROWS_PER_WORKER: usize = 128;
const DUMP_WAVE_ROWS: usize = 65_536;
const PARALLEL_COPY_MIN_BYTES: usize = 512 * 1024;

#[derive(Clone, Copy)]
pub(super) struct AbiCaps {
    pub(super) supported: bool,
    pub(super) frozendict_supported: bool,
}

static ABI_CAPS: OnceLock<AbiCaps> = OnceLock::new();

#[repr(C)]
struct PyLongHeader {
    ob_base: ffi::PyObject,
    lv_tag: usize,
}

#[derive(Clone, Copy)]
enum DirectStr<'a> {
    Ascii(&'a [u8]),
    Latin1(&'a [u8]),
    Ucs2(&'a [u16]),
    Ucs4(&'a [u32]),
}

impl DirectStr<'_> {
    #[inline(always)]
    fn kind(self) -> u8 {
        match self {
            DirectStr::Ascii(_) => 0,
            DirectStr::Latin1(_) => 1,
            DirectStr::Ucs2(_) => 2,
            DirectStr::Ucs4(_) => 4,
        }
    }
}

/// Read a compact PEP 393 `PyUnicodeObject` payload without calling CPython APIs.
#[inline(always)]
unsafe fn read_unicode_direct<'a>(obj: Object) -> Option<DirectStr<'a>> {
    unsafe {
        let ascii = obj.cast::<ffi::PyASCIIObject>();
        let state = (&raw const (*ascii).state).cast::<u8>().read();
        // Bit 5 (0x20) = compact, bit 6 (0x40) = ascii, bits 2..5 = kind (1, 2, 4).
        if state & 0x60 == 0x60 {
            let len = (*ascii).length as usize;
            let data = ascii.add(1).cast::<u8>();
            return Some(DirectStr::Ascii(slice::from_raw_parts(data, len)));
        }
        if state & 0x20 == 0 {
            return None;
        }
        let len = (*ascii).length as usize;
        let data = obj.cast::<ffi::PyCompactUnicodeObject>().add(1);
        match (state >> 2) & 0x7 {
            1 => Some(DirectStr::Latin1(slice::from_raw_parts(data.cast(), len))),
            2 => Some(DirectStr::Ucs2(slice::from_raw_parts(data.cast(), len))),
            4 => Some(DirectStr::Ucs4(slice::from_raw_parts(data.cast(), len))),
            _ => None,
        }
    }
}

/// Read a 0-, 1-, or 2-digit CPython 3.12–3.15 `PyLongObject` (up to ±2^60 - 1).
#[inline(always)]
pub(crate) unsafe fn read_long_direct(obj: Object) -> Option<i64> {
    unsafe {
        let hdr = obj.cast::<PyLongHeader>();
        let tag = (*hdr).lv_tag;
        let sign_bits = tag & 3;
        let ndigits = tag >> 3;
        let digits = hdr.add(1).cast::<u32>();
        let mag = match ndigits {
            0 => return Some(0),
            1 => u64::from(*digits),
            2 => u64::from(*digits) | (u64::from(*digits.add(1)) << 30),
            _ => return None,
        };
        if sign_bits == 2 {
            Some(-(mag as i64))
        } else {
            Some(mag as i64)
        }
    }
}

#[inline(always)]
pub(super) unsafe fn read_sequence_direct<'a>(row: Object) -> Option<&'a [Object]> {
    unsafe {
        let ty = (*row).ob_type;
        let (items, len) = if ty == &raw mut ffi::PyList_Type {
            let list = row.cast::<ffi::PyListObject>();
            ((*list).ob_item, (*list).ob_base.ob_size)
        } else if ty == &raw mut ffi::PyTuple_Type {
            let tuple = row.cast::<ffi::PyTupleObject>();
            (
                (&raw mut (*tuple).ob_item).cast::<Object>(),
                (*tuple).ob_base.ob_size,
            )
        } else {
            return None;
        };
        Some(if len == 0 {
            &[]
        } else {
            slice::from_raw_parts(items, len as usize)
        })
    }
}

pub(super) fn verify_abi(py: Python<'_>) -> AbiCaps {
    *ABI_CAPS.get_or_init(|| {
        if !dense::supported(py) {
            return AbiCaps {
                supported: false,
                frozendict_supported: false,
            };
        }
        // Self-test PEP 393 compact Unicode layout across all 4 representations.
        for sample in ["hello", "caf\u{00e9}", "\u{20ac}10", "\u{1f600}!"] {
            let s = PyString::new(py, sample);
            let ptr = s.as_ptr();
            let ok = unsafe {
                let expected_data = ffi::PyUnicode_DATA(ptr);
                let expected_len = ffi::PyUnicode_GET_LENGTH(ptr) as usize;
                let expected_kind = ffi::PyUnicode_KIND(ptr);
                match read_unicode_direct(ptr) {
                    Some(DirectStr::Ascii(b)) => {
                        expected_kind == ffi::PyUnicode_1BYTE_KIND
                            && b.len() == expected_len
                            && b.as_ptr() == expected_data.cast()
                    }
                    Some(DirectStr::Latin1(b)) => {
                        expected_kind == ffi::PyUnicode_1BYTE_KIND
                            && b.len() == expected_len
                            && b.as_ptr() == expected_data.cast()
                    }
                    Some(DirectStr::Ucs2(b)) => {
                        expected_kind == ffi::PyUnicode_2BYTE_KIND
                            && b.len() == expected_len
                            && b.as_ptr() == expected_data.cast()
                    }
                    Some(DirectStr::Ucs4(b)) => {
                        expected_kind == ffi::PyUnicode_4BYTE_KIND
                            && b.len() == expected_len
                            && b.as_ptr() == expected_data.cast()
                    }
                    None => false,
                }
            };
            if !ok {
                return AbiCaps {
                    supported: false,
                    frozendict_supported: false,
                };
            }
        }
        // Self-test PyLongObject 0/1/2-digit layout.
        for val in [
            0i64,
            1,
            -1,
            42,
            -42,
            (1i64 << 30) - 1,
            1i64 << 30,
            -(1i64 << 30),
            (1i64 << 59) + 12345,
            -((1i64 << 59) + 12345),
        ] {
            let obj = val.into_pyobject(py).unwrap();
            if unsafe { read_long_direct(obj.as_ptr()) } != Some(val) {
                return AbiCaps {
                    supported: false,
                    frozendict_supported: false,
                };
            }
        }
        // Self-test PyFloatObject layout.
        for val in [1.5f64, -2.25f64] {
            let obj = val.into_pyobject(py).unwrap();
            if unsafe { ffi::PyFloat_AS_DOUBLE(obj.as_ptr()) } != val {
                return AbiCaps {
                    supported: false,
                    frozendict_supported: false,
                };
            }
        }
        // Check PEP 814 builtins.frozendict dense layout on 3.15+.
        let frozendict_supported = (|| {
            let v = py.version_info();
            if (v.major, v.minor) < (3, 15) {
                return None;
            }
            let fd_ty = py.import("builtins").ok()?.getattr("frozendict").ok()?;
            let d = pyo3::types::PyDict::new(py);
            let k1 = PyString::new(py, "a");
            let k2 = PyString::new(py, "b");
            d.set_item(&k1, 1i64).ok()?;
            d.set_item(&k2, 2i64).ok()?;
            let fd = fd_ty.call1((&d,)).ok()?;
            let entries = unsafe { dense::entries(fd.as_ptr(), 2)? };
            Some(entries[0].key == k1.as_ptr() && entries[1].key == k2.as_ptr())
        })()
        .unwrap_or(false);

        AbiCaps {
            supported: true,
            frozendict_supported,
        }
    })
}

/// Expose `frozendict` ABI support for `py_writer/bulk.rs`.
pub(crate) fn frozendict_dense_supported(py: Python<'_>) -> bool {
    verify_abi(py).frozendict_supported
}

// ---------------------------------------------------------------------------
// Per-worker L1-friendly float cache (Wave 3 Cross-Pass Packed Float Cache)
// ---------------------------------------------------------------------------

const WORKER_FLOAT_SLOTS: usize = 256;
const WORKER_FLOAT_MISS_LIMIT: usize = 64;

#[repr(C, align(32))]
#[derive(Clone, Copy, Default)]
struct FloatSlot {
    bits: u64,
    buf: [u8; 23],
    len: u8,
}

#[derive(Default)]
struct WorkerFloatCache {
    slots: Vec<FloatSlot>,
    misses: usize,
}

impl WorkerFloatCache {
    #[inline(always)]
    fn ensure_init(&mut self) {
        if self.slots.is_empty() {
            self.slots.resize(WORKER_FLOAT_SLOTS, FloatSlot::default());
        }
    }

    #[inline(always)]
    fn measure_len(&mut self, v: f64, fbuf: &mut [u8; 32]) -> usize {
        if self.misses >= WORKER_FLOAT_MISS_LIMIT {
            return float_fmt::format_f64_py(v, fbuf).len();
        }
        self.ensure_init();
        let bits = v.to_bits();
        let slot = &mut self.slots[float_slot::<WORKER_FLOAT_SLOTS>(bits)];
        if slot.len != 0 && slot.bits == bits {
            self.misses = 0;
            return usize::from(slot.len);
        }
        let s = float_fmt::format_f64_py(v, fbuf);
        let len = s.len();
        if len <= slot.buf.len() {
            slot.bits = bits;
            slot.buf[..len].copy_from_slice(s);
            slot.len = len as u8;
        }
        self.misses += 1;
        len
    }

    #[inline(always)]
    unsafe fn write_into<D: CodeUnitDst>(
        &mut self,
        dst: *mut D,
        v: f64,
        fbuf: &mut [u8; 32],
    ) -> usize {
        unsafe {
            if self.misses >= WORKER_FLOAT_MISS_LIMIT {
                if size_of::<D>() == 1 {
                    return float_fmt::format_f64_py_into(v, dst.cast::<u8>());
                }
                let s = float_fmt::format_f64_py(v, fbuf);
                return write_ascii_slice(dst, s);
            }
            if !self.slots.is_empty() {
                let bits = v.to_bits();
                let slot = &mut self.slots[float_slot::<WORKER_FLOAT_SLOTS>(bits)];
                if slot.len != 0 && slot.bits == bits {
                    self.misses = 0;
                    let len = usize::from(slot.len);
                    return write_ascii_slice(dst, &slot.buf[..len]);
                }
            }
            self.ensure_init();
            let bits = v.to_bits();
            let s = float_fmt::format_f64_py(v, fbuf);
            let len = s.len();
            let slot = &mut self.slots[float_slot::<WORKER_FLOAT_SLOTS>(bits)];
            if len <= slot.buf.len() {
                slot.bits = bits;
                slot.buf[..len].copy_from_slice(s);
                slot.len = len as u8;
            }
            self.misses += 1;
            write_ascii_slice(dst, s)
        }
    }

    #[inline(always)]
    unsafe fn write_ascii_ptr(&mut self, dst: *mut u8, v: f64) -> usize {
        unsafe {
            if self.misses >= WORKER_FLOAT_MISS_LIMIT {
                return float_fmt::format_f64_py_into(v, dst);
            }
            self.ensure_init();
            let bits = v.to_bits();
            let slot = &mut self.slots[float_slot::<WORKER_FLOAT_SLOTS>(bits)];
            if slot.len != 0 && slot.bits == bits {
                self.misses = 0;
                let len = usize::from(slot.len);
                ptr::copy_nonoverlapping(slot.buf.as_ptr(), dst, len);
                return len;
            }
            let len = float_fmt::format_f64_py_into(v, dst);
            if len <= slot.buf.len() {
                slot.bits = bits;
                ptr::copy_nonoverlapping(dst, slot.buf.as_mut_ptr(), len);
                slot.len = len as u8;
            }
            self.misses += 1;
            len
        }
    }
}

// ---------------------------------------------------------------------------
// SIMD / SWAR quote counting (Pass 1)
// ---------------------------------------------------------------------------

#[inline(always)]
fn has_quote_u64(word: u64) -> bool {
    let x = word ^ u64::from_ne_bytes([b'"'; 8]);
    x.wrapping_sub(0x0101_0101_0101_0101) & !x & 0x8080_8080_8080_8080 != 0
}

#[inline(always)]
fn has_quote_u32(word: u32) -> bool {
    let x = word ^ u32::from_ne_bytes([b'"'; 4]);
    x.wrapping_sub(0x0101_0101) & !x & 0x8080_8080 != 0
}

#[inline(always)]
fn count_quotes_u8(s: &[u8]) -> usize {
    let len = s.len();
    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    if (16..=32).contains(&len) {
        use std::arch::aarch64::{vceqq_u8, vdupq_n_u8, vld1q_u8, vmaxvq_u8, vorrq_u8};
        unsafe {
            let q = vdupq_n_u8(b'"');
            let a = vceqq_u8(vld1q_u8(s.as_ptr()), q);
            let b = vceqq_u8(vld1q_u8(s.as_ptr().add(len - 16)), q);
            if vmaxvq_u8(vorrq_u8(a, b)) == 0 {
                return 0;
            }
        }
    }
    if len < 16 {
        if len >= 8 {
            let first = unsafe { s.as_ptr().cast::<u64>().read_unaligned() };
            let last = unsafe { s.as_ptr().add(len - 8).cast::<u64>().read_unaligned() };
            if !has_quote_u64(first) && !has_quote_u64(last) {
                return 0;
            }
        } else if len >= 4 {
            let first = unsafe { s.as_ptr().cast::<u32>().read_unaligned() };
            let last = unsafe { s.as_ptr().add(len - 4).cast::<u32>().read_unaligned() };
            if !has_quote_u32(first) && !has_quote_u32(last) {
                return 0;
            }
        }
        let mut c = 0usize;
        for &b in s {
            c += usize::from(b == b'"');
        }
        return c;
    }
    let Some(first) = memchr::memchr(b'"', s) else {
        return 0;
    };
    1 + memchr::memchr_iter(b'"', &s[first + 1..]).count()
}

#[inline(always)]
fn count_quotes_u16(s: &[u16]) -> usize {
    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    {
        use std::arch::aarch64::{vceqq_u16, vdupq_n_u16, vld1q_u16, vmaxvq_u16, vorrq_u16};
        let len = s.len();
        if len >= 8 {
            unsafe {
                let q = vdupq_n_u16(u16::from(b'"'));
                let mut pos = 0;
                let mut any = vdupq_n_u16(0);
                while pos + 8 <= len {
                    any = vorrq_u16(any, vceqq_u16(vld1q_u16(s.as_ptr().add(pos)), q));
                    pos += 8;
                }
                if pos < len {
                    any = vorrq_u16(any, vceqq_u16(vld1q_u16(s.as_ptr().add(len - 8)), q));
                }
                if vmaxvq_u16(any) == 0 {
                    return 0;
                }
            }
        }
    }
    let mut c = 0usize;
    for &ch in s {
        c += usize::from(ch == u16::from(b'"'));
    }
    c
}

#[inline(always)]
fn count_quotes_u32(s: &[u32]) -> usize {
    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    {
        use std::arch::aarch64::{vceqq_u32, vdupq_n_u32, vld1q_u32, vmaxvq_u32, vorrq_u32};
        let len = s.len();
        if len >= 4 {
            unsafe {
                let q = vdupq_n_u32(u32::from(b'"'));
                let mut pos = 0;
                let mut any = vdupq_n_u32(0);
                while pos + 4 <= len {
                    any = vorrq_u32(any, vceqq_u32(vld1q_u32(s.as_ptr().add(pos)), q));
                    pos += 4;
                }
                if pos < len {
                    any = vorrq_u32(any, vceqq_u32(vld1q_u32(s.as_ptr().add(len - 4)), q));
                }
                if vmaxvq_u32(any) == 0 {
                    return 0;
                }
            }
        }
    }
    let mut c = 0usize;
    for &ch in s {
        c += usize::from(ch == u32::from(b'"'));
    }
    c
}

// ---------------------------------------------------------------------------
// SIMD widening helpers (Pass 2: u8->u16, u8->u32, u16->u32)
// ---------------------------------------------------------------------------

#[inline(always)]
unsafe fn widen_u8_to_u16(dst: *mut u16, src: &[u8]) {
    let len = src.len();
    let mut i = 0usize;
    unsafe {
        #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
        {
            use std::arch::aarch64::{vget_high_u8, vget_low_u8, vld1q_u8, vmovl_u8, vst1q_u16};
            while i + 16 <= len {
                let v = vld1q_u8(src.as_ptr().add(i));
                vst1q_u16(dst.add(i), vmovl_u8(vget_low_u8(v)));
                vst1q_u16(dst.add(i + 8), vmovl_u8(vget_high_u8(v)));
                i += 16;
            }
        }
        #[cfg(all(target_arch = "x86_64", target_feature = "sse2"))]
        {
            use std::arch::x86_64::{
                __m128i, _mm_loadu_si128, _mm_setzero_si128, _mm_storeu_si128, _mm_unpackhi_epi8,
                _mm_unpacklo_epi8,
            };
            let zero = _mm_setzero_si128();
            while i + 16 <= len {
                let v = _mm_loadu_si128(src.as_ptr().add(i).cast::<__m128i>());
                _mm_storeu_si128(dst.add(i).cast::<__m128i>(), _mm_unpacklo_epi8(v, zero));
                _mm_storeu_si128(dst.add(i + 8).cast::<__m128i>(), _mm_unpackhi_epi8(v, zero));
                i += 16;
            }
        }
        while i < len {
            dst.add(i).write(u16::from(*src.get_unchecked(i)));
            i += 1;
        }
    }
}

#[inline(always)]
unsafe fn widen_u8_to_u32(dst: *mut u32, src: &[u8]) {
    let len = src.len();
    let mut i = 0usize;
    unsafe {
        #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
        {
            use std::arch::aarch64::{
                vget_high_u8, vget_high_u16, vget_low_u8, vget_low_u16, vld1q_u8, vmovl_u8,
                vmovl_u16, vst1q_u32,
            };
            while i + 16 <= len {
                let v = vld1q_u8(src.as_ptr().add(i));
                let lo16 = vmovl_u8(vget_low_u8(v));
                let hi16 = vmovl_u8(vget_high_u8(v));
                vst1q_u32(dst.add(i), vmovl_u16(vget_low_u16(lo16)));
                vst1q_u32(dst.add(i + 4), vmovl_u16(vget_high_u16(lo16)));
                vst1q_u32(dst.add(i + 8), vmovl_u16(vget_low_u16(hi16)));
                vst1q_u32(dst.add(i + 12), vmovl_u16(vget_high_u16(hi16)));
                i += 16;
            }
        }
        #[cfg(all(target_arch = "x86_64", target_feature = "sse2"))]
        {
            use std::arch::x86_64::{
                __m128i, _mm_loadu_si128, _mm_setzero_si128, _mm_storeu_si128, _mm_unpackhi_epi8,
                _mm_unpackhi_epi16, _mm_unpacklo_epi8, _mm_unpacklo_epi16,
            };
            let zero = _mm_setzero_si128();
            while i + 16 <= len {
                let v = _mm_loadu_si128(src.as_ptr().add(i).cast::<__m128i>());
                let lo16 = _mm_unpacklo_epi8(v, zero);
                let hi16 = _mm_unpackhi_epi8(v, zero);
                _mm_storeu_si128(dst.add(i).cast::<__m128i>(), _mm_unpacklo_epi16(lo16, zero));
                _mm_storeu_si128(
                    dst.add(i + 4).cast::<__m128i>(),
                    _mm_unpackhi_epi16(lo16, zero),
                );
                _mm_storeu_si128(
                    dst.add(i + 8).cast::<__m128i>(),
                    _mm_unpacklo_epi16(hi16, zero),
                );
                _mm_storeu_si128(
                    dst.add(i + 12).cast::<__m128i>(),
                    _mm_unpackhi_epi16(hi16, zero),
                );
                i += 16;
            }
        }
        while i < len {
            dst.add(i).write(u32::from(*src.get_unchecked(i)));
            i += 1;
        }
    }
}

#[inline(always)]
unsafe fn widen_u16_to_u32(dst: *mut u32, src: &[u16]) {
    let len = src.len();
    let mut i = 0usize;
    unsafe {
        #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
        {
            use std::arch::aarch64::{
                vget_high_u16, vget_low_u16, vld1q_u16, vmovl_u16, vst1q_u32,
            };
            while i + 8 <= len {
                let v = vld1q_u16(src.as_ptr().add(i));
                vst1q_u32(dst.add(i), vmovl_u16(vget_low_u16(v)));
                vst1q_u32(dst.add(i + 4), vmovl_u16(vget_high_u16(v)));
                i += 8;
            }
        }
        #[cfg(all(target_arch = "x86_64", target_feature = "sse2"))]
        {
            use std::arch::x86_64::{
                __m128i, _mm_loadu_si128, _mm_setzero_si128, _mm_storeu_si128, _mm_unpackhi_epi16,
                _mm_unpacklo_epi16,
            };
            let zero = _mm_setzero_si128();
            while i + 8 <= len {
                let v = _mm_loadu_si128(src.as_ptr().add(i).cast::<__m128i>());
                _mm_storeu_si128(dst.add(i).cast::<__m128i>(), _mm_unpacklo_epi16(v, zero));
                _mm_storeu_si128(
                    dst.add(i + 4).cast::<__m128i>(),
                    _mm_unpackhi_epi16(v, zero),
                );
                i += 8;
            }
        }
        while i < len {
            dst.add(i).write(u32::from(*src.get_unchecked(i)));
            i += 1;
        }
    }
}

// ---------------------------------------------------------------------------
// Direct writers (Pass 2)
// ---------------------------------------------------------------------------

trait CodeUnitDst: Copy + Send {
    fn from_u8(b: u8) -> Self;
    fn from_u16(c: u16) -> Self;
    fn from_u32(c: u32) -> Self;
    const QUOTE: Self;
}

impl CodeUnitDst for u8 {
    #[inline(always)]
    fn from_u8(b: u8) -> Self {
        b
    }
    #[inline(always)]
    fn from_u16(_: u16) -> Self {
        unreachable!()
    }
    #[inline(always)]
    fn from_u32(_: u32) -> Self {
        unreachable!()
    }
    const QUOTE: Self = b'"';
}

impl CodeUnitDst for u16 {
    #[inline(always)]
    fn from_u8(b: u8) -> Self {
        u16::from(b)
    }
    #[inline(always)]
    fn from_u16(c: u16) -> Self {
        c
    }
    #[inline(always)]
    fn from_u32(_: u32) -> Self {
        unreachable!()
    }
    const QUOTE: Self = b'"' as u16;
}

impl CodeUnitDst for u32 {
    #[inline(always)]
    fn from_u8(b: u8) -> Self {
        u32::from(b)
    }
    #[inline(always)]
    fn from_u16(c: u16) -> Self {
        u32::from(c)
    }
    #[inline(always)]
    fn from_u32(c: u32) -> Self {
        c
    }
    const QUOTE: Self = b'"' as u32;
}

#[inline(always)]
unsafe fn write_ascii_slice<D: CodeUnitDst>(dst: *mut D, src: &[u8]) -> usize {
    unsafe {
        if size_of::<D>() == 1 {
            ptr::copy_nonoverlapping(src.as_ptr(), dst.cast::<u8>(), src.len());
        } else if size_of::<D>() == 2 {
            widen_u8_to_u16(dst.cast::<u16>(), src);
        } else {
            widen_u8_to_u32(dst.cast::<u32>(), src);
        }
        src.len()
    }
}

#[inline(always)]
unsafe fn write_quoted_u8_to_u8(dst: *mut u8, bytes: &[u8]) -> usize {
    unsafe {
        let len = bytes.len();
        #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
        if (16..=32).contains(&len) {
            use std::arch::aarch64::{
                vceqq_u8, vdupq_n_u8, vld1q_u8, vmaxvq_u8, vorrq_u8, vst1q_u8,
            };
            let last = len - 16;
            let a = vld1q_u8(bytes.as_ptr());
            let b = vld1q_u8(bytes.as_ptr().add(last));
            let q = vdupq_n_u8(b'"');
            if vmaxvq_u8(vorrq_u8(vceqq_u8(a, q), vceqq_u8(b, q))) == 0 {
                dst.write(b'"');
                vst1q_u8(dst.add(1), a);
                vst1q_u8(dst.add(1 + last), b);
                dst.add(1 + len).write(b'"');
                return len + 2;
            }
        }
        if len < 16 {
            if len >= 8 {
                let first = bytes.as_ptr().cast::<u64>().read_unaligned();
                let last = bytes.as_ptr().add(len - 8).cast::<u64>().read_unaligned();
                if !has_quote_u64(first) && !has_quote_u64(last) {
                    dst.write(b'"');
                    dst.add(1).cast::<u64>().write_unaligned(first);
                    dst.add(1 + len - 8).cast::<u64>().write_unaligned(last);
                    dst.add(1 + len).write(b'"');
                    return len + 2;
                }
            } else if len >= 4 {
                let first = bytes.as_ptr().cast::<u32>().read_unaligned();
                let last = bytes.as_ptr().add(len - 4).cast::<u32>().read_unaligned();
                if !has_quote_u32(first) && !has_quote_u32(last) {
                    dst.write(b'"');
                    dst.add(1).cast::<u32>().write_unaligned(first);
                    dst.add(1 + len - 4).cast::<u32>().write_unaligned(last);
                    dst.add(1 + len).write(b'"');
                    return len + 2;
                }
            }
            dst.write(b'"');
            let mut used = 1;
            for &b in bytes {
                dst.add(used).write(b);
                used += 1;
                if b == b'"' {
                    dst.add(used).write(b'"');
                    used += 1;
                }
            }
            dst.add(used).write(b'"');
            return used + 1;
        }
        dst.write(b'"');
        let mut used = 1;
        let mut pos = 0;
        while let Some(rel) = memchr::memchr(b'"', &bytes[pos..]) {
            let count = rel + 1;
            ptr::copy_nonoverlapping(bytes.as_ptr().add(pos), dst.add(used), count);
            used += count;
            dst.add(used).write(b'"');
            used += 1;
            pos += count;
        }
        let rem = len - pos;
        ptr::copy_nonoverlapping(bytes.as_ptr().add(pos), dst.add(used), rem);
        used += rem;
        dst.add(used).write(b'"');
        used + 1
    }
}

#[inline(always)]
unsafe fn write_quoted_direct<D: CodeUnitDst, const HAS_QUOTES: bool>(
    dst: *mut D,
    s: DirectStr<'_>,
) -> usize {
    unsafe {
        if !HAS_QUOTES {
            dst.write(D::QUOTE);
            let len = match s {
                DirectStr::Ascii(b) | DirectStr::Latin1(b) => {
                    if size_of::<D>() == 1 {
                        ptr::copy_nonoverlapping(b.as_ptr(), dst.add(1).cast::<u8>(), b.len());
                    } else if size_of::<D>() == 2 {
                        widen_u8_to_u16(dst.add(1).cast::<u16>(), b);
                    } else {
                        widen_u8_to_u32(dst.add(1).cast::<u32>(), b);
                    }
                    b.len()
                }
                DirectStr::Ucs2(u) => {
                    if size_of::<D>() == 2 {
                        ptr::copy_nonoverlapping(u.as_ptr(), dst.add(1).cast::<u16>(), u.len());
                    } else {
                        widen_u16_to_u32(dst.add(1).cast::<u32>(), u);
                    }
                    u.len()
                }
                DirectStr::Ucs4(u) => {
                    ptr::copy_nonoverlapping(u.as_ptr(), dst.add(1).cast::<u32>(), u.len());
                    u.len()
                }
            };
            dst.add(1 + len).write(D::QUOTE);
            return len + 2;
        }

        if size_of::<D>() == 1 {
            let bytes = match s {
                DirectStr::Ascii(b) | DirectStr::Latin1(b) => b,
                _ => unreachable!(),
            };
            return write_quoted_u8_to_u8(dst.cast::<u8>(), bytes);
        }
        let has_q = match s {
            DirectStr::Ascii(b) | DirectStr::Latin1(b) => count_quotes_u8(b) != 0,
            DirectStr::Ucs2(u) => count_quotes_u16(u) != 0,
            DirectStr::Ucs4(u) => count_quotes_u32(u) != 0,
        };
        if !has_q {
            return write_quoted_direct::<D, false>(dst, s);
        }
        dst.write(D::QUOTE);
        let mut used = 1usize;
        match s {
            DirectStr::Ascii(b) | DirectStr::Latin1(b) => {
                for &ch in b {
                    let v = D::from_u8(ch);
                    dst.add(used).write(v);
                    used += 1;
                    if ch == b'"' {
                        dst.add(used).write(D::QUOTE);
                        used += 1;
                    }
                }
            }
            DirectStr::Ucs2(u) => {
                for &ch in u {
                    let v = D::from_u16(ch);
                    dst.add(used).write(v);
                    used += 1;
                    if ch == u16::from(b'"') {
                        dst.add(used).write(D::QUOTE);
                        used += 1;
                    }
                }
            }
            DirectStr::Ucs4(u) => {
                for &ch in u {
                    let v = D::from_u32(ch);
                    dst.add(used).write(v);
                    used += 1;
                    if ch == u32::from(b'"') {
                        dst.add(used).write(D::QUOTE);
                        used += 1;
                    }
                }
            }
        }
        dst.add(used).write(D::QUOTE);
        used + 1
    }
}

#[inline(always)]
fn direct_str_eq(a: DirectStr<'_>, b: DirectStr<'_>) -> bool {
    match (a, b) {
        (DirectStr::Ascii(x), DirectStr::Ascii(y))
        | (DirectStr::Latin1(x), DirectStr::Latin1(y)) => x == y,
        (DirectStr::Ucs2(x), DirectStr::Ucs2(y)) => x == y,
        (DirectStr::Ucs4(x), DirectStr::Ucs4(y)) => x == y,
        _ => false,
    }
}

/// Look up `expected_key` (an exact compact `PyUnicode`) in a dense `DICT_KEYS_UNICODE`
/// entry slice. Returns `Some(value)` (or `Some(null)` if absent), or `None` if a key
/// is non-compact and requires CPython fallback.
#[inline(always)]
unsafe fn lookup_dense_value(
    entries: &[dense::Entry],
    expected_key: Object,
    col: usize,
) -> Option<Object> {
    if let Some(e) = entries.get(col)
        && e.key == expected_key
    {
        return Some(e.value);
    }
    for e in entries {
        if e.key == expected_key {
            return Some(e.value);
        }
    }
    let exp_str = unsafe { read_unicode_direct(expected_key)? };
    for e in entries {
        let k_str = unsafe { read_unicode_direct(e.key)? };
        if direct_str_eq(k_str, exp_str) {
            return Some(e.value);
        }
    }
    Some(ptr::null_mut())
}

// ---------------------------------------------------------------------------
// Parallel table context & passes (row-oriented)
// ---------------------------------------------------------------------------

struct ParallelTable<'a> {
    rows: &'a [Object],
    names: Option<&'a [Object]>,
    frozendict_type: Option<*mut ffi::PyTypeObject>,
    delim: &'a [u8],
    nl: &'a [u8],
    prepend_newline: bool,
    none_ptr: Object,
    true_ptr: Object,
    false_ptr: Object,
}

// Safety: Parent holds the classic CPython GIL and executes no Python C APIs
// while workers borrow `ParallelTable`. All worker threads finish before the
// parent allocates or calls any CPython API.
unsafe impl Sync for ParallelTable<'_> {}

#[derive(Clone, Copy, Default)]
struct MeasureResult {
    ok: bool,
    chars: usize,
    max_kind: u8,
    has_quotes: bool,
}

impl ParallelTable<'_> {
    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    unsafe fn measure_cell(
        &self,
        ptr: Object,
        ibuf: &mut itoa::Buffer,
        fbuf: &mut [u8; 32],
        fcache: &mut WorkerFloatCache,
        max_kind: &mut u8,
        has_quotes: &mut bool,
    ) -> Option<usize> {
        unsafe {
            if ptr.is_null() || ptr == self.none_ptr {
                return Some(0);
            }
            let ty = (*ptr).ob_type;
            if ty == &raw mut ffi::PyUnicode_Type {
                let s = read_unicode_direct(ptr)?;
                let k = s.kind();
                if k > *max_kind {
                    *max_kind = k;
                }
                let (base_len, q) = match s {
                    DirectStr::Ascii(b) | DirectStr::Latin1(b) => (b.len(), count_quotes_u8(b)),
                    DirectStr::Ucs2(u) => (u.len(), count_quotes_u16(u)),
                    DirectStr::Ucs4(u) => (u.len(), count_quotes_u32(u)),
                };
                if q > 0 {
                    *has_quotes = true;
                }
                Some(base_len + 2 + q)
            } else if ty == &raw mut ffi::PyLong_Type {
                let n = read_long_direct(ptr)?;
                Some(ibuf.format(n).len())
            } else if ty == &raw mut ffi::PyFloat_Type {
                let v = ffi::PyFloat_AS_DOUBLE(ptr);
                Some(fcache.measure_len(v, fbuf))
            } else if ptr == self.true_ptr {
                Some(4)
            } else if ptr == self.false_ptr {
                Some(5)
            } else {
                None
            }
        }
    }

    fn measure_chunk(
        &self,
        start: usize,
        end: usize,
        fcache: &mut WorkerFloatCache,
    ) -> MeasureResult {
        let mut chars = 0usize;
        let mut max_kind = 0u8;
        let mut has_quotes = false;
        let mut ibuf = itoa::Buffer::new();
        let mut fbuf = [0u8; 32];
        let delim_len = self.delim.len();
        let nl_len = self.nl.len();

        if let Some(names) = self.names {
            let ncols = names.len();
            for r in start..end {
                if r > 0 || self.prepend_newline {
                    chars += nl_len;
                }
                let row = self.rows[r];
                let ok = unsafe {
                    let ty = (*row).ob_type;
                    (ty == &raw mut ffi::PyDict_Type || self.frozendict_type == Some(ty))
                        .then(|| dense::entries_all(row))
                        .flatten()
                };
                let Some(entries) = ok else {
                    return MeasureResult::default();
                };
                if ncols > 1 {
                    chars += delim_len * (ncols - 1);
                }
                if entries.len() == ncols && entries.iter().zip(names).all(|(e, &k)| e.key == k) {
                    for entry in entries {
                        let Some(n) = (unsafe {
                            self.measure_cell(
                                entry.value,
                                &mut ibuf,
                                &mut fbuf,
                                fcache,
                                &mut max_kind,
                                &mut has_quotes,
                            )
                        }) else {
                            return MeasureResult::default();
                        };
                        chars += n;
                    }
                } else {
                    for (c, &expected_key) in names.iter().enumerate() {
                        let Some(val) = (unsafe { lookup_dense_value(entries, expected_key, c) })
                        else {
                            return MeasureResult::default();
                        };
                        let Some(n) = (unsafe {
                            self.measure_cell(
                                val,
                                &mut ibuf,
                                &mut fbuf,
                                fcache,
                                &mut max_kind,
                                &mut has_quotes,
                            )
                        }) else {
                            return MeasureResult::default();
                        };
                        chars += n;
                    }
                }
            }
        } else {
            for r in start..end {
                if r > 0 || self.prepend_newline {
                    chars += nl_len;
                }
                let Some(items) = (unsafe { read_sequence_direct(self.rows[r]) }) else {
                    return MeasureResult::default();
                };
                let ncols = items.len();
                if ncols > 1 {
                    chars += delim_len * (ncols - 1);
                }
                for &cell in items {
                    let Some(n) = (unsafe {
                        self.measure_cell(
                            cell,
                            &mut ibuf,
                            &mut fbuf,
                            fcache,
                            &mut max_kind,
                            &mut has_quotes,
                        )
                    }) else {
                        return MeasureResult::default();
                    };
                    chars += n;
                }
            }
        }

        MeasureResult {
            ok: true,
            chars,
            max_kind,
            has_quotes,
        }
    }

    #[inline(always)]
    unsafe fn write_cell<D: CodeUnitDst, const HAS_QUOTES: bool>(
        &self,
        dst: *mut D,
        ptr: Object,
        ibuf: &mut itoa::Buffer,
        fbuf: &mut [u8; 32],
        fcache: &mut WorkerFloatCache,
    ) -> usize {
        unsafe {
            if ptr.is_null() || ptr == self.none_ptr {
                return 0;
            }
            let ty = (*ptr).ob_type;
            if ty == &raw mut ffi::PyUnicode_Type {
                let s = read_unicode_direct(ptr).unwrap_unchecked();
                write_quoted_direct::<D, HAS_QUOTES>(dst, s)
            } else if ty == &raw mut ffi::PyLong_Type {
                let n = read_long_direct(ptr).unwrap_unchecked();
                write_ascii_slice(dst, ibuf.format(n).as_bytes())
            } else if ty == &raw mut ffi::PyFloat_Type {
                let v = ffi::PyFloat_AS_DOUBLE(ptr);
                fcache.write_into(dst, v, fbuf)
            } else if ptr == self.true_ptr {
                write_ascii_slice(dst, b"true")
            } else {
                write_ascii_slice(dst, b"false")
            }
        }
    }

    fn write_chunk<D: CodeUnitDst, const HAS_QUOTES: bool>(
        &self,
        start: usize,
        end: usize,
        out: &mut [D],
        fcache: &mut WorkerFloatCache,
    ) {
        let mut pos = 0usize;
        let mut ibuf = itoa::Buffer::new();
        let mut fbuf = [0u8; 32];
        let base = out.as_mut_ptr();

        if let Some(names) = self.names {
            let ncols = names.len();
            for r in start..end {
                unsafe {
                    if r > 0 || self.prepend_newline {
                        pos += write_ascii_slice(base.add(pos), self.nl);
                    }
                    let entries = dense::entries_all(self.rows[r]).unwrap_unchecked();
                    if entries.len() == ncols && entries.iter().zip(names).all(|(e, &k)| e.key == k)
                    {
                        for (c, entry) in entries.iter().enumerate() {
                            if c > 0 {
                                pos += write_ascii_slice(base.add(pos), self.delim);
                            }
                            pos += self.write_cell::<D, HAS_QUOTES>(
                                base.add(pos),
                                entry.value,
                                &mut ibuf,
                                &mut fbuf,
                                fcache,
                            );
                        }
                    } else {
                        for (c, &expected_key) in names.iter().enumerate() {
                            if c > 0 {
                                pos += write_ascii_slice(base.add(pos), self.delim);
                            }
                            let val =
                                lookup_dense_value(entries, expected_key, c).unwrap_unchecked();
                            pos += self.write_cell::<D, HAS_QUOTES>(
                                base.add(pos),
                                val,
                                &mut ibuf,
                                &mut fbuf,
                                fcache,
                            );
                        }
                    }
                }
            }
        } else {
            for r in start..end {
                unsafe {
                    if r > 0 || self.prepend_newline {
                        pos += write_ascii_slice(base.add(pos), self.nl);
                    }
                    let items = read_sequence_direct(self.rows[r]).unwrap_unchecked();
                    for (c, &cell) in items.iter().enumerate() {
                        if c > 0 {
                            pos += write_ascii_slice(base.add(pos), self.delim);
                        }
                        pos += self.write_cell::<D, HAS_QUOTES>(
                            base.add(pos),
                            cell,
                            &mut ibuf,
                            &mut fbuf,
                            fcache,
                        );
                    }
                }
            }
        }
        debug_assert_eq!(pos, out.len());
    }

    /// Single-pass ASCII chunk encoder writing directly through a raw `*mut u8`
    /// cursor with a per-row reserve check and `WorkerFloatCache`.
    /// Returns `None` if any cell is non-ASCII or unsupported (falls back cleanly).
    fn encode_ascii_chunk_once(
        &self,
        start: usize,
        end: usize,
        bytes_per_row_hint: usize,
    ) -> Option<Vec<u8>> {
        let mut out = Vec::with_capacity((end - start).saturating_mul(bytes_per_row_hint).max(256));
        let mut ibuf = itoa::Buffer::new();
        let mut fcache = WorkerFloatCache::default();
        let delim = self.delim;
        let delim_len = delim.len();
        let nl = self.nl;
        let nl_len = nl.len();

        #[inline(always)]
        unsafe fn ensure_cap(out: &mut Vec<u8>, cur: usize, needed: usize) -> *mut u8 {
            if out.capacity() - cur < needed {
                unsafe { out.set_len(cur) };
                out.reserve(needed);
            }
            out.as_mut_ptr()
        }

        let mut cur = 0usize;

        if let Some(names) = self.names {
            let ncols = names.len();
            let row_fixed = nl_len + ncols.saturating_mul(32 + delim_len);
            for r in start..end {
                let row = self.rows[r];
                let entries = unsafe {
                    let ty = (*row).ob_type;
                    (ty == &raw mut ffi::PyDict_Type || self.frozendict_type == Some(ty))
                        .then(|| dense::entries(row, ncols))
                        .flatten()
                }?;
                unsafe {
                    let mut base = ensure_cap(&mut out, cur, row_fixed);
                    if r > 0 || self.prepend_newline {
                        ptr::copy_nonoverlapping(nl.as_ptr(), base.add(cur), nl_len);
                        cur += nl_len;
                    }
                    for (c, (entry, &expected_key)) in entries.iter().zip(names).enumerate() {
                        if entry.key != expected_key {
                            return None;
                        }
                        if c > 0 {
                            ptr::copy_nonoverlapping(delim.as_ptr(), base.add(cur), delim_len);
                            cur += delim_len;
                        }
                        let ptr = entry.value;
                        if ptr.is_null() || ptr == self.none_ptr {
                            continue;
                        }
                        let ty = (*ptr).ob_type;
                        if ty == &raw mut ffi::PyFloat_Type {
                            let v = ffi::PyFloat_AS_DOUBLE(ptr);
                            cur += fcache.write_ascii_ptr(base.add(cur), v);
                        } else if ty == &raw mut ffi::PyLong_Type {
                            let n = read_long_direct(ptr)?;
                            let s = ibuf.format(n).as_bytes();
                            ptr::copy_nonoverlapping(s.as_ptr(), base.add(cur), s.len());
                            cur += s.len();
                        } else if ty == &raw mut ffi::PyUnicode_Type {
                            let DirectStr::Ascii(bytes) = read_unicode_direct(ptr)? else {
                                return None;
                            };
                            let extra = bytes.len() * 2 + 2 + (ncols - c) * (32 + delim_len);
                            if out.capacity() - cur < extra {
                                base = ensure_cap(&mut out, cur, extra);
                            }
                            cur += write_quoted_u8_to_u8(base.add(cur), bytes);
                        } else if ptr == self.true_ptr {
                            ptr::copy_nonoverlapping(b"true".as_ptr(), base.add(cur), 4);
                            cur += 4;
                        } else if ptr == self.false_ptr {
                            ptr::copy_nonoverlapping(b"false".as_ptr(), base.add(cur), 5);
                            cur += 5;
                        } else {
                            return None;
                        }
                    }
                }
            }
        } else {
            for r in start..end {
                let items = unsafe { read_sequence_direct(self.rows[r]) }?;
                let ncols = items.len();
                let row_fixed = nl_len + ncols.saturating_mul(32 + delim_len);
                unsafe {
                    let mut base = ensure_cap(&mut out, cur, row_fixed);
                    if r > 0 || self.prepend_newline {
                        ptr::copy_nonoverlapping(nl.as_ptr(), base.add(cur), nl_len);
                        cur += nl_len;
                    }
                    for (c, &ptr) in items.iter().enumerate() {
                        if c > 0 {
                            ptr::copy_nonoverlapping(delim.as_ptr(), base.add(cur), delim_len);
                            cur += delim_len;
                        }
                        if ptr.is_null() || ptr == self.none_ptr {
                            continue;
                        }
                        let ty = (*ptr).ob_type;
                        if ty == &raw mut ffi::PyFloat_Type {
                            let v = ffi::PyFloat_AS_DOUBLE(ptr);
                            cur += fcache.write_ascii_ptr(base.add(cur), v);
                        } else if ty == &raw mut ffi::PyLong_Type {
                            let n = read_long_direct(ptr)?;
                            let s = ibuf.format(n).as_bytes();
                            ptr::copy_nonoverlapping(s.as_ptr(), base.add(cur), s.len());
                            cur += s.len();
                        } else if ty == &raw mut ffi::PyUnicode_Type {
                            let DirectStr::Ascii(bytes) = read_unicode_direct(ptr)? else {
                                return None;
                            };
                            let extra = bytes.len() * 2 + 2 + (ncols - c) * (32 + delim_len);
                            if out.capacity() - cur < extra {
                                base = ensure_cap(&mut out, cur, extra);
                            }
                            cur += write_quoted_u8_to_u8(base.add(cur), bytes);
                        } else if ptr == self.true_ptr {
                            ptr::copy_nonoverlapping(b"true".as_ptr(), base.add(cur), 4);
                            cur += 4;
                        } else if ptr == self.false_ptr {
                            ptr::copy_nonoverlapping(b"false".as_ptr(), base.add(cur), 5);
                            cur += 5;
                        } else {
                            return None;
                        }
                    }
                }
            }
        }
        unsafe { out.set_len(cur) };
        Some(out)
    }
}

fn sample_has_float(table: &ParallelTable<'_>) -> bool {
    let mut saw_float = false;
    let limit = table.rows.len().min(4);
    for i in 0..limit {
        let row = table.rows[i];
        unsafe {
            if let Some(names) = table.names {
                let ty = (*row).ob_type;
                if ty != &raw mut ffi::PyDict_Type && table.frozendict_type != Some(ty) {
                    return false;
                }
                let Some(entries) = dense::entries(row, names.len()) else {
                    return false;
                };
                for e in entries {
                    let p = e.value;
                    if p.is_null() {
                        continue;
                    }
                    let vty = (*p).ob_type;
                    if vty == &raw mut ffi::PyFloat_Type {
                        saw_float = true;
                    } else if vty == &raw mut ffi::PyUnicode_Type
                        && !matches!(read_unicode_direct(p), Some(DirectStr::Ascii(_)))
                    {
                        return false;
                    }
                }
            } else {
                let Some(items) = read_sequence_direct(row) else {
                    return false;
                };
                for &p in items {
                    if p.is_null() {
                        continue;
                    }
                    let vty = (*p).ob_type;
                    if vty == &raw mut ffi::PyFloat_Type {
                        saw_float = true;
                    } else if vty == &raw mut ffi::PyUnicode_Type
                        && !matches!(read_unicode_direct(p), Some(DirectStr::Ascii(_)))
                    {
                        return false;
                    }
                }
            }
        }
    }
    saw_float
}

// ---------------------------------------------------------------------------
// Parallel columnar table (zero-copy PyBuffer + &[Object] columns)
// ---------------------------------------------------------------------------

enum DirectColumn<'a> {
    Empty,
    I64(&'a [i64]),
    F64(&'a [f64]),
    Objects(&'a [Object]),
}

struct ColumnarTable<'a> {
    cols: &'a [DirectColumn<'a>],
    start_row: usize,
    delim: &'a [u8],
    nl: &'a [u8],
    prepend_newline: bool,
    none_ptr: Object,
    true_ptr: Object,
    false_ptr: Object,
}

unsafe impl Sync for ColumnarTable<'_> {}

impl ColumnarTable<'_> {
    fn has_float_col(&self) -> bool {
        self.cols.iter().any(|c| match c {
            DirectColumn::F64(_) => true,
            DirectColumn::Objects(objs) => objs
                .get(self.start_row..)
                .unwrap_or(&[])
                .iter()
                .take(4)
                .any(|&p| !p.is_null() && unsafe { (*p).ob_type == &raw mut ffi::PyFloat_Type }),
            _ => false,
        })
    }

    fn measure_chunk(
        &self,
        start: usize,
        end: usize,
        fcache: &mut WorkerFloatCache,
    ) -> MeasureResult {
        let mut chars = 0usize;
        let mut max_kind = 0u8;
        let mut has_quotes = false;
        let mut ibuf = itoa::Buffer::new();
        let mut fbuf = [0u8; 32];
        let delim_len = self.delim.len();
        let nl_len = self.nl.len();
        let ncols = self.cols.len();

        for r in start..end {
            if r > self.start_row || self.prepend_newline {
                chars += nl_len;
            }
            if ncols > 1 {
                chars += delim_len * (ncols - 1);
            }
            for col in self.cols {
                match col {
                    DirectColumn::Empty => {}
                    DirectColumn::I64(v) => {
                        if r < v.len() {
                            chars += ibuf.format(v[r]).len();
                        }
                    }
                    DirectColumn::F64(v) => {
                        if r < v.len() {
                            chars += fcache.measure_len(v[r], &mut fbuf);
                        }
                    }
                    DirectColumn::Objects(objs) => {
                        if r < objs.len() {
                            let ptr = objs[r];
                            if ptr.is_null() || ptr == self.none_ptr {
                                continue;
                            }
                            let ty = unsafe { (*ptr).ob_type };
                            if ty == &raw mut ffi::PyUnicode_Type {
                                let Some(s) = (unsafe { read_unicode_direct(ptr) }) else {
                                    return MeasureResult::default();
                                };
                                let k = s.kind();
                                if k > max_kind {
                                    max_kind = k;
                                }
                                let (base_len, q) = match s {
                                    DirectStr::Ascii(b) | DirectStr::Latin1(b) => {
                                        (b.len(), count_quotes_u8(b))
                                    }
                                    DirectStr::Ucs2(u) => (u.len(), count_quotes_u16(u)),
                                    DirectStr::Ucs4(u) => (u.len(), count_quotes_u32(u)),
                                };
                                if q > 0 {
                                    has_quotes = true;
                                }
                                chars += base_len + 2 + q;
                            } else if ty == &raw mut ffi::PyLong_Type {
                                let Some(n) = (unsafe { read_long_direct(ptr) }) else {
                                    return MeasureResult::default();
                                };
                                chars += ibuf.format(n).len();
                            } else if ty == &raw mut ffi::PyFloat_Type {
                                let v = unsafe { ffi::PyFloat_AS_DOUBLE(ptr) };
                                chars += fcache.measure_len(v, &mut fbuf);
                            } else if ptr == self.true_ptr {
                                chars += 4;
                            } else if ptr == self.false_ptr {
                                chars += 5;
                            } else {
                                return MeasureResult::default();
                            }
                        }
                    }
                }
            }
        }

        MeasureResult {
            ok: true,
            chars,
            max_kind,
            has_quotes,
        }
    }

    fn write_chunk<D: CodeUnitDst, const HAS_QUOTES: bool>(
        &self,
        start: usize,
        end: usize,
        out: &mut [D],
        fcache: &mut WorkerFloatCache,
    ) {
        let mut pos = 0usize;
        let mut ibuf = itoa::Buffer::new();
        let mut fbuf = [0u8; 32];
        let base = out.as_mut_ptr();

        for r in start..end {
            unsafe {
                if r > self.start_row || self.prepend_newline {
                    pos += write_ascii_slice(base.add(pos), self.nl);
                }
                for (c, col) in self.cols.iter().enumerate() {
                    if c > 0 {
                        pos += write_ascii_slice(base.add(pos), self.delim);
                    }
                    match col {
                        DirectColumn::Empty => {}
                        DirectColumn::I64(v) => {
                            if r < v.len() {
                                pos +=
                                    write_ascii_slice(base.add(pos), ibuf.format(v[r]).as_bytes());
                            }
                        }
                        DirectColumn::F64(v) => {
                            if r < v.len() {
                                pos += fcache.write_into(base.add(pos), v[r], &mut fbuf);
                            }
                        }
                        DirectColumn::Objects(objs) => {
                            if r < objs.len() {
                                let ptr = objs[r];
                                if ptr.is_null() || ptr == self.none_ptr {
                                    continue;
                                }
                                let ty = (*ptr).ob_type;
                                if ty == &raw mut ffi::PyUnicode_Type {
                                    let s = read_unicode_direct(ptr).unwrap_unchecked();
                                    pos += write_quoted_direct::<D, HAS_QUOTES>(base.add(pos), s);
                                } else if ty == &raw mut ffi::PyLong_Type {
                                    let n = read_long_direct(ptr).unwrap_unchecked();
                                    pos +=
                                        write_ascii_slice(base.add(pos), ibuf.format(n).as_bytes());
                                } else if ty == &raw mut ffi::PyFloat_Type {
                                    let v = ffi::PyFloat_AS_DOUBLE(ptr);
                                    pos += fcache.write_into(base.add(pos), v, &mut fbuf);
                                } else if ptr == self.true_ptr {
                                    pos += write_ascii_slice(base.add(pos), b"true");
                                } else {
                                    pos += write_ascii_slice(base.add(pos), b"false");
                                }
                            }
                        }
                    }
                }
            }
        }
        debug_assert_eq!(pos, out.len());
    }

    fn encode_ascii_chunk_once(
        &self,
        start: usize,
        end: usize,
        bytes_per_row_hint: usize,
    ) -> Option<Vec<u8>> {
        let mut out = Vec::with_capacity((end - start).saturating_mul(bytes_per_row_hint).max(256));
        let mut ibuf = itoa::Buffer::new();
        let mut fcache = WorkerFloatCache::default();
        let delim = self.delim;
        let delim_len = delim.len();
        let nl = self.nl;
        let nl_len = nl.len();
        let ncols = self.cols.len();
        let row_fixed = nl_len + ncols.saturating_mul(32 + delim_len);

        #[inline(always)]
        unsafe fn ensure_cap(out: &mut Vec<u8>, cur: usize, needed: usize) -> *mut u8 {
            if out.capacity() - cur < needed {
                unsafe { out.set_len(cur) };
                out.reserve(needed);
            }
            out.as_mut_ptr()
        }

        let mut cur = 0usize;
        for r in start..end {
            unsafe {
                let mut base = ensure_cap(&mut out, cur, row_fixed);
                if r > self.start_row || self.prepend_newline {
                    ptr::copy_nonoverlapping(nl.as_ptr(), base.add(cur), nl_len);
                    cur += nl_len;
                }
                for (c, col) in self.cols.iter().enumerate() {
                    if c > 0 {
                        ptr::copy_nonoverlapping(delim.as_ptr(), base.add(cur), delim_len);
                        cur += delim_len;
                    }
                    match col {
                        DirectColumn::Empty => {}
                        DirectColumn::I64(v) => {
                            if r < v.len() {
                                let s = ibuf.format(v[r]).as_bytes();
                                ptr::copy_nonoverlapping(s.as_ptr(), base.add(cur), s.len());
                                cur += s.len();
                            }
                        }
                        DirectColumn::F64(v) => {
                            if r < v.len() {
                                cur += fcache.write_ascii_ptr(base.add(cur), v[r]);
                            }
                        }
                        DirectColumn::Objects(objs) => {
                            if r < objs.len() {
                                let ptr = objs[r];
                                if ptr.is_null() || ptr == self.none_ptr {
                                    continue;
                                }
                                let ty = (*ptr).ob_type;
                                if ty == &raw mut ffi::PyUnicode_Type {
                                    let DirectStr::Ascii(bytes) = read_unicode_direct(ptr)? else {
                                        return None;
                                    };
                                    let extra =
                                        bytes.len() * 2 + 2 + (ncols - c) * (32 + delim_len);
                                    if out.capacity() - cur < extra {
                                        base = ensure_cap(&mut out, cur, extra);
                                    }
                                    cur += write_quoted_u8_to_u8(base.add(cur), bytes);
                                } else if ty == &raw mut ffi::PyLong_Type {
                                    let n = read_long_direct(ptr)?;
                                    let s = ibuf.format(n).as_bytes();
                                    ptr::copy_nonoverlapping(s.as_ptr(), base.add(cur), s.len());
                                    cur += s.len();
                                } else if ty == &raw mut ffi::PyFloat_Type {
                                    let v = ffi::PyFloat_AS_DOUBLE(ptr);
                                    cur += fcache.write_ascii_ptr(base.add(cur), v);
                                } else if ptr == self.true_ptr {
                                    ptr::copy_nonoverlapping(b"true".as_ptr(), base.add(cur), 4);
                                    cur += 4;
                                } else if ptr == self.false_ptr {
                                    ptr::copy_nonoverlapping(b"false".as_ptr(), base.add(cur), 5);
                                    cur += 5;
                                } else {
                                    return None;
                                }
                            }
                        }
                    }
                }
            }
        }
        unsafe { out.set_len(cur) };
        Some(out)
    }
}

// ---------------------------------------------------------------------------
// Header measurement & writing
// ---------------------------------------------------------------------------

fn measure_header(keys: &[String], delim_len: usize, nl_len: usize) -> (usize, u8) {
    let mut chars = 0usize;
    let mut max_kind = 0u8;
    for (i, k) in keys.iter().enumerate() {
        if i > 0 {
            chars += delim_len;
        }
        chars += 2;
        for ch in k.chars() {
            chars += 1 + usize::from(ch == '"');
            let code = ch as u32;
            let k_kind = if code <= 0x7f {
                0
            } else if code <= 0xff {
                1
            } else if code <= 0xffff {
                2
            } else {
                4
            };
            if k_kind > max_kind {
                max_kind = k_kind;
            }
        }
    }
    chars += nl_len;
    (chars, max_kind)
}

fn write_header<D: CodeUnitDst>(out: &mut [D], keys: &[String], delim: &[u8], nl: &[u8]) {
    let mut pos = 0usize;
    let base = out.as_mut_ptr();
    unsafe {
        for (i, k) in keys.iter().enumerate() {
            if i > 0 {
                pos += write_ascii_slice(base.add(pos), delim);
            }
            base.add(pos).write(D::QUOTE);
            pos += 1;
            for ch in k.chars() {
                let code = ch as u32;
                let cu = if size_of::<D>() == 1 {
                    D::from_u8(code as u8)
                } else if size_of::<D>() == 2 {
                    D::from_u16(code as u16)
                } else {
                    D::from_u32(code)
                };
                base.add(pos).write(cu);
                pos += 1;
                if ch == '"' {
                    base.add(pos).write(D::QUOTE);
                    pos += 1;
                }
            }
            base.add(pos).write(D::QUOTE);
            pos += 1;
        }
        pos += write_ascii_slice(base.add(pos), nl);
    }
    debug_assert_eq!(pos, out.len());
}

// ---------------------------------------------------------------------------
// Partition & parallel pass orchestration
// ---------------------------------------------------------------------------

fn partition_ranges(total_rows: usize, workers: usize) -> Vec<(usize, usize)> {
    let mut ranges = Vec::with_capacity(workers);
    let base_chunk = total_rows / workers;
    let extra = total_rows % workers;
    let mut offset = 0usize;
    for w in 0..workers {
        let len = base_chunk + usize::from(w < extra);
        ranges.push((offset, offset + len));
        offset += len;
    }
    ranges
}

struct WriteTask<'a, D> {
    chunk: &'a mut [D],
    range: (usize, usize),
    has_quotes: bool,
    cache: &'a mut WorkerFloatCache,
}

fn run_write_pass<D: CodeUnitDst>(
    table: &ParallelTable<'_>,
    buf: &mut [D],
    header_keys: Option<&[String]>,
    header_chars: usize,
    ranges: &[(usize, usize)],
    results: &[MeasureResult],
    caches: &mut [WorkerFloatCache],
) {
    let (hdr_slice, mut rest) = buf.split_at_mut(header_chars);
    if let Some(keys) = header_keys {
        write_header(hdr_slice, keys, table.delim, table.nl);
    }
    let mut tasks: Vec<WriteTask<'_, D>> = Vec::with_capacity(ranges.len());
    for ((res, &range), cache) in results.iter().zip(ranges).zip(caches.iter_mut()) {
        let (chunk, tail) = rest.split_at_mut(res.chars);
        tasks.push(WriteTask {
            chunk,
            range,
            has_quotes: res.has_quotes,
            cache,
        });
        rest = tail;
    }
    debug_assert!(rest.is_empty());

    run_mut_slice(&mut tasks, |_, task| {
        let (s, e) = task.range;
        if task.has_quotes {
            table.write_chunk::<D, true>(s, e, task.chunk, task.cache);
        } else {
            table.write_chunk::<D, false>(s, e, task.chunk, task.cache);
        }
    });
}

fn run_columnar_write_pass<D: CodeUnitDst>(
    table: &ColumnarTable<'_>,
    buf: &mut [D],
    header_keys: Option<&[String]>,
    header_chars: usize,
    ranges: &[(usize, usize)],
    results: &[MeasureResult],
    caches: &mut [WorkerFloatCache],
) {
    let (hdr_slice, mut rest) = buf.split_at_mut(header_chars);
    if let Some(keys) = header_keys {
        write_header(hdr_slice, keys, table.delim, table.nl);
    }
    let mut tasks: Vec<WriteTask<'_, D>> = Vec::with_capacity(ranges.len());
    for ((res, &range), cache) in results.iter().zip(ranges).zip(caches.iter_mut()) {
        let (chunk, tail) = rest.split_at_mut(res.chars);
        tasks.push(WriteTask {
            chunk,
            range,
            has_quotes: res.has_quotes,
            cache,
        });
        rest = tail;
    }
    debug_assert!(rest.is_empty());

    run_mut_slice(&mut tasks, |_, task| {
        let (s, e) = task.range;
        if task.has_quotes {
            table.write_chunk::<D, true>(s, e, task.chunk, task.cache);
        } else {
            table.write_chunk::<D, false>(s, e, task.chunk, task.cache);
        }
    });
}

fn copy_chunks_parallel_into_slice(
    dst_all: &mut [u8],
    header_keys: Option<&[String]>,
    header_chars: usize,
    delim: &[u8],
    nl: &[u8],
    mut chunks: Vec<Option<Vec<u8>>>,
) {
    let (hdr_slice, mut rest) = dst_all.split_at_mut(header_chars);
    if let Some(keys) = header_keys {
        write_header(hdr_slice, keys, delim, nl);
    }
    if rest.len() < PARALLEL_COPY_MIN_BYTES {
        for slot in chunks.drain(..) {
            let src = slot.unwrap();
            let (part, tail) = rest.split_at_mut(src.len());
            part.copy_from_slice(&src);
            drop(src);
            rest = tail;
        }
        debug_assert!(rest.is_empty());
        return;
    }
    let mut pairs: Vec<(&mut [u8], Option<Vec<u8>>)> = Vec::with_capacity(chunks.len());
    for slot in chunks.drain(..) {
        let len = slot.as_ref().unwrap().len();
        let (part, tail) = rest.split_at_mut(len);
        pairs.push((part, slot));
        rest = tail;
    }
    debug_assert!(rest.is_empty());

    run_mut_slice(&mut pairs, |_, (dst, src)| {
        let src = src.take().unwrap();
        dst.copy_from_slice(&src);
        drop(src);
    });
}

// ---------------------------------------------------------------------------
// Core slice parallel encoder (shared by stringify_py, bytes_py, StreamEncoder)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub(super) fn try_encode_slice_parallel(
    py: Python<'_>,
    rows: &[Object],
    key_ptrs: Option<&[Object]>,
    header_keys: Option<&[String]>,
    frozendict_type: Option<*mut ffi::PyTypeObject>,
    delim: &[u8],
    nl: &[u8],
    prepend_newline: bool,
    as_bytes: bool,
) -> PyResult<Option<Py<PyAny>>> {
    let total_rows = rows.len();
    if total_rows < MIN_PARALLEL_ROWS {
        return Ok(None);
    }
    let workers = crate::core::worker_budget(usize::MAX, total_rows / MIN_ROWS_PER_WORKER);
    if workers < 2 {
        return Ok(None);
    }

    let table = ParallelTable {
        rows,
        names: key_ptrs,
        frozendict_type,
        delim,
        nl,
        prepend_newline,
        none_ptr: unsafe { ffi::Py_None() },
        true_ptr: unsafe { ffi::Py_True() },
        false_ptr: unsafe { ffi::Py_False() },
    };

    let ranges = partition_ranges(total_rows, workers);

    // Single-pass ASCII float encoding for float-heavy datasets (no 500k cap).
    if sample_has_float(&table) {
        let (header_chars, header_kind) = match header_keys {
            Some(keys) => measure_header(keys, delim.len(), nl.len()),
            None => (0, 0),
        };
        if header_kind == 0 {
            let bytes_per_row_hint = if total_rows <= 2048 {
                128
            } else {
                let sample_end = total_rows.min(16);
                let mut sample_cache = WorkerFloatCache {
                    slots: Vec::new(),
                    misses: WORKER_FLOAT_MISS_LIMIT,
                };
                let sample = table.measure_chunk(0, sample_end, &mut sample_cache);
                if sample.ok && sample_end > 0 {
                    (sample.chars / sample_end).saturating_mul(9) / 8 + 8
                } else {
                    128
                }
            };
            let mut chunks: Vec<Option<Vec<u8>>> = (0..workers).map(|_| None).collect();
            run_mut_slice(&mut chunks, |i, slot| {
                let (s, e) = ranges[i];
                *slot = table.encode_ascii_chunk_once(s, e, bytes_per_row_hint);
            });
            if chunks.iter().all(Option::is_some) {
                let total_bytes: usize = header_chars
                    + chunks
                        .iter()
                        .map(|c| c.as_ref().unwrap().len())
                        .sum::<usize>();
                if as_bytes {
                    let py_bytes = unsafe {
                        ffi::PyBytes_FromStringAndSize(ptr::null(), total_bytes as ffi::Py_ssize_t)
                    };
                    if py_bytes.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    unsafe {
                        let data_ptr = ffi::PyBytes_AS_STRING(py_bytes).cast_mut().cast::<u8>();
                        let dst_all = slice::from_raw_parts_mut(data_ptr, total_bytes);
                        copy_chunks_parallel_into_slice(
                            dst_all,
                            header_keys,
                            header_chars,
                            delim,
                            nl,
                            chunks,
                        );
                    }
                    return Ok(Some(unsafe { py_from_owned_ptr(py, py_bytes) }));
                }
                let py_str = unsafe { ffi::PyUnicode_New(total_bytes as ffi::Py_ssize_t, 0x7f) };
                if py_str.is_null() {
                    return Err(PyErr::fetch(py));
                }
                unsafe {
                    let data_ptr = ffi::PyUnicode_DATA(py_str).cast::<u8>();
                    let dst_all = slice::from_raw_parts_mut(data_ptr, total_bytes);
                    copy_chunks_parallel_into_slice(
                        dst_all,
                        header_keys,
                        header_chars,
                        delim,
                        nl,
                        chunks,
                    );
                }
                return Ok(Some(unsafe { py_from_owned_ptr(py, py_str) }));
            }
        }
    }

    // Pass 1: measure exact codepoint counts, max PEP 393 kind, has_quotes, and warm float caches.
    let mut pass1: Vec<(MeasureResult, WorkerFloatCache)> = (0..workers)
        .map(|_| (MeasureResult::default(), WorkerFloatCache::default()))
        .collect();
    run_mut_slice(&mut pass1, |i, (res_slot, cache)| {
        let (s, e) = ranges[i];
        *res_slot = table.measure_chunk(s, e, cache);
    });

    if pass1.iter().any(|(r, _)| !r.ok) {
        return Ok(None);
    }

    let (header_chars, header_kind) = match header_keys {
        Some(keys) => measure_header(keys, delim.len(), nl.len()),
        None => (0, 0),
    };

    let mut total_chars = header_chars;
    let mut max_kind = header_kind;
    let mut results = Vec::with_capacity(workers);
    let mut caches = Vec::with_capacity(workers);
    for (r, c) in pass1 {
        total_chars += r.chars;
        if r.max_kind > max_kind {
            max_kind = r.max_kind;
        }
        results.push(r);
        caches.push(c);
    }

    if as_bytes {
        // Direct-to-PyBytes fast path for ASCII output (non-ASCII falls back to UTF-8 encoder).
        if max_kind != 0 {
            return Ok(None);
        }
        let py_bytes =
            unsafe { ffi::PyBytes_FromStringAndSize(ptr::null(), total_chars as ffi::Py_ssize_t) };
        if py_bytes.is_null() {
            return Err(PyErr::fetch(py));
        }
        unsafe {
            let data_ptr = ffi::PyBytes_AS_STRING(py_bytes).cast_mut().cast::<u8>();
            let slice = slice::from_raw_parts_mut(data_ptr, total_chars);
            run_write_pass(
                &table,
                slice,
                header_keys,
                header_chars,
                &ranges,
                &results,
                &mut caches,
            );
        }
        return Ok(Some(unsafe { py_from_owned_ptr(py, py_bytes) }));
    }

    let maxchar: ffi::Py_UCS4 = match max_kind {
        0 => 0x7f,
        1 => 0xff,
        2 => 0xffff,
        _ => 0x10_ffff,
    };

    let py_str = unsafe { ffi::PyUnicode_New(total_chars as ffi::Py_ssize_t, maxchar) };
    if py_str.is_null() {
        return Err(PyErr::fetch(py));
    }

    unsafe {
        let data_ptr = ffi::PyUnicode_DATA(py_str);
        match max_kind {
            0 | 1 => {
                let slice = slice::from_raw_parts_mut(data_ptr.cast::<u8>(), total_chars);
                run_write_pass(
                    &table,
                    slice,
                    header_keys,
                    header_chars,
                    &ranges,
                    &results,
                    &mut caches,
                );
            }
            2 => {
                let slice = slice::from_raw_parts_mut(data_ptr.cast::<u16>(), total_chars);
                run_write_pass(
                    &table,
                    slice,
                    header_keys,
                    header_chars,
                    &ranges,
                    &results,
                    &mut caches,
                );
            }
            _ => {
                let slice = slice::from_raw_parts_mut(data_ptr.cast::<u32>(), total_chars);
                run_write_pass(
                    &table,
                    slice,
                    header_keys,
                    header_chars,
                    &ranges,
                    &results,
                    &mut caches,
                );
            }
        }
    }

    Ok(Some(unsafe { py_from_owned_ptr(py, py_str) }))
}

// ---------------------------------------------------------------------------
// Columnar parallel helper (zero-copy PyBuffer pinning)
// ---------------------------------------------------------------------------

enum PinnedColumn<'py> {
    Empty,
    I64(PyBuffer<i64>, usize),
    F64(PyBuffer<f64>, usize),
    Seq(Bound<'py, PyAny>),
}

impl<'py> PinnedColumn<'py> {
    fn try_pin(obj: &Bound<'py, PyAny>) -> Option<Self> {
        if obj.is_exact_instance_of::<PyList>() || obj.is_exact_instance_of::<PyTuple>() {
            return Some(Self::Seq(obj.clone()));
        }
        if let Ok(buf) = PyBuffer::<f64>::get(obj)
            && buf.dimensions() == 1
            && buf.is_c_contiguous()
            && buf.item_size() == 8
            && buf.format().to_str() == Ok("d")
        {
            let len = buf.item_count();
            return Some(Self::F64(buf, len));
        }
        if let Ok(buf) = PyBuffer::<i64>::get(obj)
            && buf.dimensions() == 1
            && buf.is_c_contiguous()
            && buf.item_size() == 8
            && buf.format().to_str() == Ok("q")
        {
            let len = buf.item_count();
            return Some(Self::I64(buf, len));
        }
        None
    }

    fn len(&self) -> usize {
        match self {
            Self::Empty => 0,
            Self::I64(_, n) | Self::F64(_, n) => *n,
            Self::Seq(obj) => unsafe { read_sequence_direct(obj.as_ptr()).map_or(0, |s| s.len()) },
        }
    }

    fn as_direct(&self) -> DirectColumn<'_> {
        match self {
            Self::Empty => DirectColumn::Empty,
            Self::I64(buf, n) => {
                if *n == 0 {
                    DirectColumn::I64(&[])
                } else {
                    DirectColumn::I64(unsafe {
                        slice::from_raw_parts(buf.buf_ptr().cast::<i64>(), *n)
                    })
                }
            }
            Self::F64(buf, n) => {
                if *n == 0 {
                    DirectColumn::F64(&[])
                } else {
                    DirectColumn::F64(unsafe {
                        slice::from_raw_parts(buf.buf_ptr().cast::<f64>(), *n)
                    })
                }
            }
            Self::Seq(obj) => {
                DirectColumn::Objects(unsafe { read_sequence_direct(obj.as_ptr()).unwrap() })
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn try_encode_columnar_range_parallel(
    py: Python<'_>,
    cols: &[Option<Py<PyAny>>],
    header_keys: Option<&[String]>,
    start: usize,
    end: usize,
    delim: &[u8],
    nl: &[u8],
    as_bytes: bool,
    prepend_newline: bool,
) -> PyResult<Option<Py<PyAny>>> {
    if end.saturating_sub(start) < MIN_PARALLEL_ROWS || !delim.is_ascii() || !nl.is_ascii() {
        return Ok(None);
    }
    if !verify_abi(py).supported {
        return Ok(None);
    }
    let mut pinned = Vec::with_capacity(cols.len());
    for col_opt in cols {
        match col_opt {
            None => pinned.push(PinnedColumn::Empty),
            Some(col_py) => {
                let Some(pc) = PinnedColumn::try_pin(col_py.bind(py)) else {
                    return Ok(None);
                };
                pinned.push(pc);
            }
        }
    }
    try_encode_pinned_columnar_range(
        py,
        &pinned,
        header_keys,
        start,
        end,
        delim,
        nl,
        as_bytes,
        prepend_newline,
    )
}

#[allow(clippy::too_many_arguments)]
fn try_encode_pinned_columnar_range(
    py: Python<'_>,
    pinned: &[PinnedColumn<'_>],
    header_keys: Option<&[String]>,
    start: usize,
    end: usize,
    delim: &[u8],
    nl: &[u8],
    as_bytes: bool,
    prepend_newline: bool,
) -> PyResult<Option<Py<PyAny>>> {
    let row_count = end.saturating_sub(start);
    if row_count < MIN_PARALLEL_ROWS {
        return Ok(None);
    }
    let workers = crate::core::worker_budget(usize::MAX, row_count / MIN_ROWS_PER_WORKER);
    if workers < 2 {
        return Ok(None);
    }

    let direct_cols: Vec<DirectColumn<'_>> = pinned.iter().map(PinnedColumn::as_direct).collect();
    let table = ColumnarTable {
        cols: &direct_cols,
        start_row: start,
        delim,
        nl,
        prepend_newline,
        none_ptr: unsafe { ffi::Py_None() },
        true_ptr: unsafe { ffi::Py_True() },
        false_ptr: unsafe { ffi::Py_False() },
    };

    let ranges: Vec<(usize, usize)> = partition_ranges(row_count, workers)
        .into_iter()
        .map(|(s, e)| (start + s, start + e))
        .collect();

    if table.has_float_col() {
        let (header_chars, header_kind) = match header_keys {
            Some(keys) => measure_header(keys, delim.len(), nl.len()),
            None => (0, 0),
        };
        if header_kind == 0 {
            let sample_len = row_count.min(32);
            let mut sample_cache = WorkerFloatCache::default();
            let sample = table.measure_chunk(start, start + sample_len, &mut sample_cache);
            let bytes_per_row_hint = if sample.ok && sample_len > 0 {
                (sample.chars / sample_len).saturating_mul(9) / 8 + 8
            } else {
                128
            };
            let mut chunks: Vec<Option<Vec<u8>>> = (0..workers).map(|_| None).collect();
            run_mut_slice(&mut chunks, |i, slot| {
                let (s, e) = ranges[i];
                *slot = table.encode_ascii_chunk_once(s, e, bytes_per_row_hint);
            });
            if chunks.iter().all(Option::is_some) {
                let total_bytes: usize = header_chars
                    + chunks
                        .iter()
                        .map(|c| c.as_ref().unwrap().len())
                        .sum::<usize>();
                if as_bytes {
                    let py_bytes = unsafe {
                        ffi::PyBytes_FromStringAndSize(ptr::null(), total_bytes as ffi::Py_ssize_t)
                    };
                    if py_bytes.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    unsafe {
                        let data_ptr = ffi::PyBytes_AS_STRING(py_bytes).cast_mut().cast::<u8>();
                        let dst_all = slice::from_raw_parts_mut(data_ptr, total_bytes);
                        copy_chunks_parallel_into_slice(
                            dst_all,
                            header_keys,
                            header_chars,
                            delim,
                            nl,
                            chunks,
                        );
                    }
                    return Ok(Some(unsafe { py_from_owned_ptr(py, py_bytes) }));
                }
                let py_str = unsafe { ffi::PyUnicode_New(total_bytes as ffi::Py_ssize_t, 0x7f) };
                if py_str.is_null() {
                    return Err(PyErr::fetch(py));
                }
                unsafe {
                    let data_ptr = ffi::PyUnicode_DATA(py_str).cast::<u8>();
                    let dst_all = slice::from_raw_parts_mut(data_ptr, total_bytes);
                    copy_chunks_parallel_into_slice(
                        dst_all,
                        header_keys,
                        header_chars,
                        delim,
                        nl,
                        chunks,
                    );
                }
                return Ok(Some(unsafe { py_from_owned_ptr(py, py_str) }));
            }
        }
    }

    let mut pass1: Vec<(MeasureResult, WorkerFloatCache)> = (0..workers)
        .map(|_| (MeasureResult::default(), WorkerFloatCache::default()))
        .collect();
    run_mut_slice(&mut pass1, |i, (res_slot, cache)| {
        let (s, e) = ranges[i];
        *res_slot = table.measure_chunk(s, e, cache);
    });

    if pass1.iter().any(|(r, _)| !r.ok) {
        return Ok(None);
    }

    let (header_chars, header_kind) = match header_keys {
        Some(keys) => measure_header(keys, delim.len(), nl.len()),
        None => (0, 0),
    };
    let mut total_chars = header_chars;
    let mut max_kind = header_kind;
    let mut results = Vec::with_capacity(workers);
    let mut caches = Vec::with_capacity(workers);
    for (r, c) in pass1 {
        total_chars += r.chars;
        if r.max_kind > max_kind {
            max_kind = r.max_kind;
        }
        results.push(r);
        caches.push(c);
    }

    if as_bytes {
        if max_kind != 0 {
            return Ok(None);
        }
        let py_bytes =
            unsafe { ffi::PyBytes_FromStringAndSize(ptr::null(), total_chars as ffi::Py_ssize_t) };
        if py_bytes.is_null() {
            return Err(PyErr::fetch(py));
        }
        unsafe {
            let data_ptr = ffi::PyBytes_AS_STRING(py_bytes).cast_mut().cast::<u8>();
            let slice = slice::from_raw_parts_mut(data_ptr, total_chars);
            run_columnar_write_pass(
                &table,
                slice,
                header_keys,
                header_chars,
                &ranges,
                &results,
                &mut caches,
            );
        }
        return Ok(Some(unsafe { py_from_owned_ptr(py, py_bytes) }));
    }

    let maxchar: ffi::Py_UCS4 = match max_kind {
        0 => 0x7f,
        1 => 0xff,
        2 => 0xffff,
        _ => 0x10_ffff,
    };
    let py_str = unsafe { ffi::PyUnicode_New(total_chars as ffi::Py_ssize_t, maxchar) };
    if py_str.is_null() {
        return Err(PyErr::fetch(py));
    }
    unsafe {
        let data_ptr = ffi::PyUnicode_DATA(py_str);
        match max_kind {
            0 | 1 => {
                let slice = slice::from_raw_parts_mut(data_ptr.cast::<u8>(), total_chars);
                run_columnar_write_pass(
                    &table,
                    slice,
                    header_keys,
                    header_chars,
                    &ranges,
                    &results,
                    &mut caches,
                );
            }
            2 => {
                let slice = slice::from_raw_parts_mut(data_ptr.cast::<u16>(), total_chars);
                run_columnar_write_pass(
                    &table,
                    slice,
                    header_keys,
                    header_chars,
                    &ranges,
                    &results,
                    &mut caches,
                );
            }
            _ => {
                let slice = slice::from_raw_parts_mut(data_ptr.cast::<u32>(), total_chars);
                run_columnar_write_pass(
                    &table,
                    slice,
                    header_keys,
                    header_chars,
                    &ranges,
                    &results,
                    &mut caches,
                );
            }
        }
    }
    Ok(Some(unsafe { py_from_owned_ptr(py, py_str) }))
}

#[allow(clippy::too_many_arguments)]
fn try_encode_columnar_parallel(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delim: &[u8],
    nl: &[u8],
    header_mode: &EncodeHeader,
    layout: EncodeLayout,
    builtin_frozendict: Option<&Bound<'_, PyAny>>,
    as_bytes: bool,
) -> PyResult<Option<Py<PyAny>>> {
    let mut pinned: Vec<PinnedColumn<'_>> = Vec::new();
    let mut header_keys_storage: Option<Vec<String>> = None;
    let mut row_count = 0usize;

    if let Some(mapping) = MappingKind::from_bound(data, builtin_frozendict) {
        if layout == EncodeLayout::Rows || mapping.is_empty()? {
            return Ok(None);
        }
        let items = mapping.items_snapshot(py)?;
        for (_, v) in &items {
            if !is_valid_columnar_vector(v) {
                return Ok(None);
            }
        }
        let keys = match header_mode {
            EncodeHeader::Explicit(names) => {
                let ks: Vec<String> = names
                    .iter()
                    .map(|b| String::from_utf8_lossy(b).into_owned())
                    .collect();
                for k in &ks {
                    let k_py = PyString::new(py, k);
                    match mapping.get_opt(py, k_py.as_any())? {
                        Some(v) => {
                            let Some(pc) = PinnedColumn::try_pin(&v) else {
                                return Ok(None);
                            };
                            row_count = row_count.max(pc.len());
                            pinned.push(pc);
                        }
                        None => pinned.push(PinnedColumn::Empty),
                    }
                }
                ks
            }
            _ => {
                let mut ks = Vec::with_capacity(items.len());
                for (k, v) in &items {
                    ks.push(k.str()?.extract::<String>()?);
                    let Some(pc) = PinnedColumn::try_pin(v) else {
                        return Ok(None);
                    };
                    row_count = row_count.max(pc.len());
                    pinned.push(pc);
                }
                ks
            }
        };
        let should_emit_header = match header_mode {
            EncodeHeader::Auto | EncodeHeader::Explicit(_) => true,
            EncodeHeader::Bool(b) => *b,
        };
        if should_emit_header
            && (!keys.is_empty() || matches!(header_mode, EncodeHeader::Explicit(_)))
        {
            header_keys_storage = Some(keys);
        }
    } else if layout == EncodeLayout::Columns {
        let Ok(seq) = data.cast::<PySequence>() else {
            return Ok(None);
        };
        let total_outer = seq.len()?;
        if total_outer == 0 {
            return Ok(None);
        }
        for c in 0..total_outer {
            let col_obj = seq.get_item(c)?;
            if !is_valid_columnar_vector(&col_obj) {
                return Ok(None);
            }
            let Some(pc) = PinnedColumn::try_pin(&col_obj) else {
                return Ok(None);
            };
            row_count = row_count.max(pc.len());
            pinned.push(pc);
        }
        if let EncodeHeader::Explicit(names) = header_mode {
            header_keys_storage = Some(
                names
                    .iter()
                    .map(|b| String::from_utf8_lossy(b).into_owned())
                    .collect(),
            );
        }
    } else {
        return Ok(None);
    }

    try_encode_pinned_columnar_range(
        py,
        &pinned,
        header_keys_storage.as_deref(),
        0,
        row_count,
        delim,
        nl,
        as_bytes,
        false,
    )
}

// ---------------------------------------------------------------------------
// Public entrypoints for stringify_py, bytes_py, and dump_path_py
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn try_encode_parallel_impl(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delimiter: &str,
    newline: &str,
    header_opt: Option<&Bound<'_, PyAny>>,
    cast_opt: Option<&Bound<'_, PyAny>>,
    layout_opt: Option<&str>,
    as_bytes: bool,
) -> PyResult<Option<Py<PyAny>>> {
    if !delimiter.is_ascii() || !newline.is_ascii() {
        return Ok(None);
    }
    if let Some(c) = cast_opt
        && !c.is_none()
        && !c.is_instance_of::<pyo3::types::PyBool>()
    {
        return Ok(None);
    }
    let caps = verify_abi(py);
    if !caps.supported {
        return Ok(None);
    }
    let layout = parse_encode_layout(layout_opt)?;
    let header_mode = parse_encode_header(header_opt)?;
    let builtin_frozendict = if caps.frozendict_supported {
        super::resolve_builtin_frozendict_type(py)
    } else {
        None
    };

    let delim = delimiter.as_bytes();
    let nl = newline.as_bytes();

    // Columnar path (Mapping or explicit layout="columns").
    if layout == EncodeLayout::Columns
        || MappingKind::from_bound(data, builtin_frozendict.as_ref()).is_some()
    {
        return try_encode_columnar_parallel(
            py,
            data,
            delim,
            nl,
            &header_mode,
            layout,
            builtin_frozendict.as_ref(),
            as_bytes,
        );
    }

    if !data.is_exact_instance_of::<PyList>() && !data.is_exact_instance_of::<PyTuple>() {
        return Ok(None);
    }
    let Some(rows) = (unsafe { read_sequence_direct(data.as_ptr()) }) else {
        return Ok(None);
    };
    if rows.len() < MIN_PARALLEL_ROWS {
        return Ok(None);
    }

    let first_row = unsafe { Bound::from_borrowed_ptr(py, rows[0]) };
    let first_mapping = MappingKind::from_bound(&first_row, builtin_frozendict.as_ref());
    let is_dict_mode = first_mapping.is_some();

    let mut owned_lookup_keys: Vec<Py<PyAny>> = Vec::new();
    let mut key_ptrs: Vec<Object> = Vec::new();
    let mut header_keys_storage: Option<Vec<String>> = None;

    let should_emit_header = match &header_mode {
        EncodeHeader::Auto => is_dict_mode,
        EncodeHeader::Bool(b) => *b,
        EncodeHeader::Explicit(_) => true,
    };

    if let Some(m0) = first_mapping {
        match &m0 {
            MappingKind::ExactDict(_) | MappingKind::ExactFrozenDict(_) => {}
            MappingKind::DictSubclass(_) | MappingKind::Mapping(_) => return Ok(None),
        }
        match &header_mode {
            EncodeHeader::Explicit(_) => return Ok(None),
            EncodeHeader::Auto | EncodeHeader::Bool(_) => {
                let items0 = m0.items_snapshot(py)?;
                let mut ks = Vec::with_capacity(items0.len());
                owned_lookup_keys.reserve(items0.len());
                key_ptrs.reserve(items0.len());
                for (key, _) in items0 {
                    let Ok(text) = key.cast_exact::<PyString>() else {
                        return Ok(None);
                    };
                    ks.push(text.to_str()?.to_owned());
                    key_ptrs.push(key.as_ptr());
                    owned_lookup_keys.push(key.unbind());
                }
                if should_emit_header && !ks.is_empty() {
                    header_keys_storage = Some(ks);
                }
            }
        }
    } else if let EncodeHeader::Explicit(names) = &header_mode
        && should_emit_header
    {
        header_keys_storage = Some(
            names
                .iter()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .collect(),
        );
    }

    let frozendict_type = builtin_frozendict
        .as_ref()
        .map(|t| t.as_ptr().cast::<ffi::PyTypeObject>());

    let res = try_encode_slice_parallel(
        py,
        rows,
        is_dict_mode.then_some(key_ptrs.as_slice()),
        header_keys_storage.as_deref(),
        frozendict_type,
        delim,
        nl,
        false,
        as_bytes,
    );
    drop(owned_lookup_keys);
    res
}

/// Attempt parallel direct-to-`PyUnicode` encoding for `stringify_py`.
#[allow(clippy::too_many_arguments)]
pub(super) fn try_stringify_parallel(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delimiter: &str,
    newline: &str,
    header_opt: Option<&Bound<'_, PyAny>>,
    cast_opt: Option<&Bound<'_, PyAny>>,
    layout_opt: Option<&str>,
) -> PyResult<Option<Py<PyAny>>> {
    try_encode_parallel_impl(
        py, data, delimiter, newline, header_opt, cast_opt, layout_opt, false,
    )
}

/// Attempt parallel direct-to-`PyBytes` encoding for `bytes_py`.
#[allow(clippy::too_many_arguments)]
pub(super) fn try_bytes_parallel(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delimiter: &str,
    newline: &str,
    header_opt: Option<&Bound<'_, PyAny>>,
    cast_opt: Option<&Bound<'_, PyAny>>,
    layout_opt: Option<&str>,
) -> PyResult<Option<Py<PyAny>>> {
    try_encode_parallel_impl(
        py, data, delimiter, newline, header_opt, cast_opt, layout_opt, true,
    )
}

/// Attempt parallel direct-to-`File` ASCII encoding in bounded waves with zero
/// `PyBytes` allocation. Returns `Ok(true)` if the entire file was written, or
/// `Ok(false)` before creating/truncating the file if fallback is required.
#[allow(clippy::too_many_arguments)]
pub(super) fn try_dump_path_parallel(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    path: &str,
    delimiter: &str,
    newline: &str,
    header_opt: Option<&Bound<'_, PyAny>>,
    cast_opt: Option<&Bound<'_, PyAny>>,
    layout_opt: Option<&str>,
) -> PyResult<bool> {
    if !delimiter.is_ascii() || !newline.is_ascii() {
        return Ok(false);
    }
    if let Some(c) = cast_opt
        && !c.is_none()
        && !c.is_instance_of::<pyo3::types::PyBool>()
    {
        return Ok(false);
    }
    let caps = verify_abi(py);
    if !caps.supported {
        return Ok(false);
    }
    let layout = parse_encode_layout(layout_opt)?;
    if layout == EncodeLayout::Columns {
        return Ok(false);
    }
    if !data.is_exact_instance_of::<PyList>() && !data.is_exact_instance_of::<PyTuple>() {
        return Ok(false);
    }
    let Some(rows) = (unsafe { read_sequence_direct(data.as_ptr()) }) else {
        return Ok(false);
    };
    let total_rows = rows.len();
    if total_rows < MIN_PARALLEL_ROWS {
        return Ok(false);
    }

    let header_mode = parse_encode_header(header_opt)?;
    let builtin_frozendict = if caps.frozendict_supported {
        super::resolve_builtin_frozendict_type(py)
    } else {
        None
    };

    let first_row = unsafe { Bound::from_borrowed_ptr(py, rows[0]) };
    let first_mapping = MappingKind::from_bound(&first_row, builtin_frozendict.as_ref());
    let is_dict_mode = first_mapping.is_some();

    let mut owned_lookup_keys: Vec<Py<PyAny>> = Vec::new();
    let mut key_ptrs: Vec<Object> = Vec::new();
    let mut header_keys_storage: Option<Vec<String>> = None;

    let should_emit_header = match &header_mode {
        EncodeHeader::Auto => is_dict_mode,
        EncodeHeader::Bool(b) => *b,
        EncodeHeader::Explicit(_) => true,
    };

    if let Some(m0) = first_mapping {
        match &m0 {
            MappingKind::ExactDict(_) | MappingKind::ExactFrozenDict(_) => {}
            MappingKind::DictSubclass(_) | MappingKind::Mapping(_) => return Ok(false),
        }
        match &header_mode {
            EncodeHeader::Explicit(_) => return Ok(false),
            EncodeHeader::Auto | EncodeHeader::Bool(_) => {
                let items0 = m0.items_snapshot(py)?;
                let mut ks = Vec::with_capacity(items0.len());
                owned_lookup_keys.reserve(items0.len());
                key_ptrs.reserve(items0.len());
                for (key, _) in items0 {
                    let Ok(text) = key.cast_exact::<PyString>() else {
                        return Ok(false);
                    };
                    ks.push(text.to_str()?.to_owned());
                    key_ptrs.push(key.as_ptr());
                    owned_lookup_keys.push(key.unbind());
                }
                if should_emit_header && !ks.is_empty() {
                    header_keys_storage = Some(ks);
                }
            }
        }
    } else if let EncodeHeader::Explicit(names) = &header_mode
        && should_emit_header
    {
        header_keys_storage = Some(
            names
                .iter()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .collect(),
        );
    }

    let delim = delimiter.as_bytes();
    let nl = newline.as_bytes();
    let (header_chars, header_kind) = match &header_keys_storage {
        Some(keys) => measure_header(keys, delim.len(), nl.len()),
        None => (0, 0),
    };
    if header_kind != 0 {
        return Ok(false);
    }

    let frozendict_type = builtin_frozendict
        .as_ref()
        .map(|t| t.as_ptr().cast::<ffi::PyTypeObject>());

    // Validate & encode the first wave BEFORE creating the output file so we
    // never leave a partial file on fallback.
    let mut wave_start = 0usize;
    let mut writer: Option<BufWriter<File>> = None;
    let mut bytes_per_row_hint = 128usize;

    while wave_start < total_rows {
        let wave_end = (wave_start + DUMP_WAVE_ROWS).min(total_rows);
        let wave_rows = &rows[wave_start..wave_end];
        let wave_len = wave_rows.len();
        let workers = crate::core::worker_budget(usize::MAX, wave_len / MIN_ROWS_PER_WORKER);
        let table = ParallelTable {
            rows: wave_rows,
            names: is_dict_mode.then_some(key_ptrs.as_slice()),
            frozendict_type,
            delim,
            nl,
            prepend_newline: wave_start > 0,
            none_ptr: unsafe { ffi::Py_None() },
            true_ptr: unsafe { ffi::Py_True() },
            false_ptr: unsafe { ffi::Py_False() },
        };

        if wave_start == 0 {
            let sample_end = wave_len.min(32);
            let mut sc = WorkerFloatCache::default();
            let sample = table.measure_chunk(0, sample_end, &mut sc);
            if !sample.ok || sample.max_kind != 0 {
                return Ok(false);
            }
            if let Some(avg) = sample.chars.checked_div(sample_end) {
                bytes_per_row_hint = avg.saturating_mul(9) / 8 + 8;
            }
        }

        let ranges = partition_ranges(wave_len, workers);
        let mut chunks: Vec<Option<Vec<u8>>> = (0..workers).map(|_| None).collect();
        run_mut_slice(&mut chunks, |i, slot| {
            let (s, e) = ranges[i];
            *slot = table.encode_ascii_chunk_once(s, e, bytes_per_row_hint);
        });

        if chunks.iter().any(Option::is_none) {
            if writer.is_some() {
                // Rare: non-ASCII appeared in a later wave; fall back cleanly by
                // truncating/rewriting via the general path.
                drop(writer);
            }
            return Ok(false);
        }

        let is_first_wave = wave_start == 0;
        let hdr_bytes = if is_first_wave {
            if let Some(keys) = header_keys_storage.as_deref() {
                let mut hb = vec![0u8; header_chars];
                write_header(&mut hb, keys, delim, nl);
                Some(hb)
            } else {
                None
            }
        } else {
            None
        };

        let io_res: std::io::Result<()> = py.detach(|| {
            let w = match writer.as_mut() {
                Some(w) => w,
                None => {
                    let f = File::create(path)?;
                    writer.insert(BufWriter::with_capacity(256 * 1024, f))
                }
            };
            if let Some(hb) = hdr_bytes {
                w.write_all(&hb)?;
            }
            for chunk in chunks.into_iter().flatten() {
                w.write_all(&chunk)?;
            }
            Ok(())
        });
        io_res?;
        wave_start = wave_end;
    }

    if let Some(mut w) = writer {
        py.detach(|| w.flush())?;
    }
    drop(owned_lookup_keys);
    Ok(true)
}
