//! Two-pass parallel direct-to-`PyUnicode` encoder for `stringify_py`.
//!
//! On classic CPython 3.12–3.15 GIL builds, while the caller holds the GIL and
//! executes no Python C APIs, worker threads can safely read immutable CPython
//! object payloads (`PyList`, `PyTuple`, dense `PyDict`/PEP 814 `frozendict`,
//! compact PEP 393 `PyUnicode`, 1–2 digit `PyLong`, `PyFloat`, `PyBool`, `None`):
//!
//! 1. Pass 1 (parallel): compute each chunk's exact output code-point length and
//!    maximum PEP 393 character kind (`ASCII`, `Latin-1`, `UCS-2`, `UCS-4`).
//! 2. Allocate a single exact-size `PyUnicode_New(total_chars, maxchar)`.
//! 3. Pass 2 (parallel): encode each chunk directly into its disjoint slice of
//!    the `PyUnicode` backing buffer — zero intermediate `Vec<u8>`, zero UTF-8
//!    re-decoding, and 1× Peak RSS Δ.

use std::ptr;
use std::slice;
use std::sync::OnceLock;

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::types::{PyList, PyString, PyTuple};

use crate::core::ryu::format_f64_py;
use crate::py_util::py_from_owned_ptr;
use crate::py_writer::dict::dense;

use super::{EncodeHeader, EncodeLayout, MappingKind, parse_encode_header, parse_encode_layout};

type Object = *mut ffi::PyObject;

const MIN_PARALLEL_ROWS: usize = 2048;
const MIN_ROWS_PER_WORKER: usize = 1024;
const MAX_WORKERS: usize = 12;

#[derive(Clone, Copy)]
struct AbiCaps {
    supported: bool,
    frozendict_supported: bool,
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
unsafe fn read_long_direct(obj: Object) -> Option<i64> {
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
unsafe fn read_sequence_direct<'a>(row: Object) -> Option<&'a [Object]> {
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

fn verify_abi(py: Python<'_>) -> AbiCaps {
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

// ---------------------------------------------------------------------------
// SIMD / fast quote counting (Pass 1)
// ---------------------------------------------------------------------------

#[inline(always)]
fn count_quotes_u8(s: &[u8]) -> usize {
    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    {
        use std::arch::aarch64::{vceqq_u8, vdupq_n_u8, vld1q_u8, vmaxvq_u8, vorrq_u8};
        let len = s.len();
        if (16..=32).contains(&len) {
            unsafe {
                let q = vdupq_n_u8(b'"');
                let a = vceqq_u8(vld1q_u8(s.as_ptr()), q);
                let b = vceqq_u8(vld1q_u8(s.as_ptr().add(len - 16)), q);
                if vmaxvq_u8(vorrq_u8(a, b)) == 0 {
                    return 0;
                }
            }
        }
    }
    if s.len() < 16 {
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
    let mut c = 0usize;
    for &ch in s {
        c += usize::from(ch == u32::from(b'"'));
    }
    c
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
        } else {
            for (i, &b) in src.iter().enumerate() {
                dst.add(i).write(D::from_u8(b));
            }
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
unsafe fn write_quoted_direct<D: CodeUnitDst>(dst: *mut D, s: DirectStr<'_>) -> usize {
    unsafe {
        if size_of::<D>() == 1 {
            let bytes = match s {
                DirectStr::Ascii(b) | DirectStr::Latin1(b) => b,
                _ => unreachable!(),
            };
            return write_quoted_u8_to_u8(dst.cast::<u8>(), bytes);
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

// ---------------------------------------------------------------------------
// Parallel table context & passes
// ---------------------------------------------------------------------------

struct ParallelTable<'a> {
    rows: &'a [Object],
    names: Option<&'a [Object]>,
    frozendict_type: Option<*mut ffi::PyTypeObject>,
    delim: &'a [u8],
    nl: &'a [u8],
    none_ptr: Object,
    true_ptr: Object,
    false_ptr: Object,
}

// Safety: Parent holds the classic CPython GIL and executes no Python C APIs
// while workers borrow `ParallelTable`. All worker threads join before the
// parent allocates or calls any CPython API.
unsafe impl Sync for ParallelTable<'_> {}

#[derive(Clone, Copy, Default)]
struct MeasureResult {
    ok: bool,
    chars: usize,
    max_kind: u8,
}

impl ParallelTable<'_> {
    #[inline(always)]
    unsafe fn measure_cell(
        &self,
        ptr: Object,
        ibuf: &mut itoa::Buffer,
        fbuf: &mut [u8; 32],
        max_kind: &mut u8,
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
                let extra = match s {
                    DirectStr::Ascii(b) | DirectStr::Latin1(b) => b.len() + 2 + count_quotes_u8(b),
                    DirectStr::Ucs2(u) => u.len() + 2 + count_quotes_u16(u),
                    DirectStr::Ucs4(u) => u.len() + 2 + count_quotes_u32(u),
                };
                Some(extra)
            } else if ty == &raw mut ffi::PyLong_Type {
                let n = read_long_direct(ptr)?;
                Some(ibuf.format(n).len())
            } else if ty == &raw mut ffi::PyFloat_Type {
                let v = ffi::PyFloat_AS_DOUBLE(ptr);
                Some(format_f64_py(v, fbuf).len())
            } else if ptr == self.true_ptr {
                Some(4)
            } else if ptr == self.false_ptr {
                Some(5)
            } else {
                None
            }
        }
    }

    fn measure_chunk(&self, start: usize, end: usize) -> MeasureResult {
        let mut chars = 0usize;
        let mut max_kind = 0u8;
        let mut ibuf = itoa::Buffer::new();
        let mut fbuf = [0u8; 32];
        let delim_len = self.delim.len();
        let nl_len = self.nl.len();

        if let Some(names) = self.names {
            let ncols = names.len();
            for r in start..end {
                if r > 0 {
                    chars += nl_len;
                }
                let row = self.rows[r];
                let ok = unsafe {
                    let ty = (*row).ob_type;
                    (ty == &raw mut ffi::PyDict_Type || self.frozendict_type == Some(ty))
                        .then(|| dense::entries(row, ncols))
                        .flatten()
                };
                let Some(entries) = ok else {
                    return MeasureResult::default();
                };
                if ncols > 1 {
                    chars += delim_len * (ncols - 1);
                }
                for (entry, &expected_key) in entries.iter().zip(names) {
                    if entry.key != expected_key {
                        return MeasureResult::default();
                    }
                    let Some(n) = (unsafe {
                        self.measure_cell(entry.value, &mut ibuf, &mut fbuf, &mut max_kind)
                    }) else {
                        return MeasureResult::default();
                    };
                    chars += n;
                }
            }
        } else {
            for r in start..end {
                if r > 0 {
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
                    let Some(n) =
                        (unsafe { self.measure_cell(cell, &mut ibuf, &mut fbuf, &mut max_kind) })
                    else {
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
        }
    }

    #[inline(always)]
    unsafe fn write_cell<D: CodeUnitDst>(
        &self,
        dst: *mut D,
        ptr: Object,
        ibuf: &mut itoa::Buffer,
        fbuf: &mut [u8; 32],
    ) -> usize {
        unsafe {
            if ptr.is_null() || ptr == self.none_ptr {
                return 0;
            }
            let ty = (*ptr).ob_type;
            if ty == &raw mut ffi::PyUnicode_Type {
                let s = read_unicode_direct(ptr).unwrap_unchecked();
                write_quoted_direct(dst, s)
            } else if ty == &raw mut ffi::PyLong_Type {
                let n = read_long_direct(ptr).unwrap_unchecked();
                write_ascii_slice(dst, ibuf.format(n).as_bytes())
            } else if ty == &raw mut ffi::PyFloat_Type {
                let v = ffi::PyFloat_AS_DOUBLE(ptr);
                write_ascii_slice(dst, format_f64_py(v, fbuf))
            } else if ptr == self.true_ptr {
                write_ascii_slice(dst, b"true")
            } else {
                write_ascii_slice(dst, b"false")
            }
        }
    }

    fn write_chunk<D: CodeUnitDst>(&self, start: usize, end: usize, out: &mut [D]) {
        let mut pos = 0usize;
        let mut ibuf = itoa::Buffer::new();
        let mut fbuf = [0u8; 32];
        let base = out.as_mut_ptr();

        if let Some(names) = self.names {
            let ncols = names.len();
            for r in start..end {
                unsafe {
                    if r > 0 {
                        pos += write_ascii_slice(base.add(pos), self.nl);
                    }
                    let entries = dense::entries(self.rows[r], ncols).unwrap_unchecked();
                    for (c, entry) in entries.iter().enumerate() {
                        if c > 0 {
                            pos += write_ascii_slice(base.add(pos), self.delim);
                        }
                        pos += self.write_cell(base.add(pos), entry.value, &mut ibuf, &mut fbuf);
                    }
                }
            }
        } else {
            for r in start..end {
                unsafe {
                    if r > 0 {
                        pos += write_ascii_slice(base.add(pos), self.nl);
                    }
                    let items = read_sequence_direct(self.rows[r]).unwrap_unchecked();
                    for (c, &cell) in items.iter().enumerate() {
                        if c > 0 {
                            pos += write_ascii_slice(base.add(pos), self.delim);
                        }
                        pos += self.write_cell(base.add(pos), cell, &mut ibuf, &mut fbuf);
                    }
                }
            }
        }
        debug_assert_eq!(pos, out.len());
    }

    /// Single-pass ASCII chunk encoder into a caller-owned `Vec<u8>`.
    /// Used when float cells are present so each float is formatted only once
    /// and scattered `PyFloat`/`PyLong` heap objects are traversed in one pass.
    /// Returns `None` if any cell is non-ASCII or unsupported (falls back cleanly).
    fn encode_ascii_chunk_once(
        &self,
        start: usize,
        end: usize,
        bytes_per_row_hint: usize,
    ) -> Option<Vec<u8>> {
        let mut out = Vec::with_capacity((end - start).saturating_mul(bytes_per_row_hint));
        let mut ibuf = itoa::Buffer::new();
        let mut fbuf = [0u8; 32];

        let mut push_cell = |ptr: Object, out: &mut Vec<u8>| -> Option<()> {
            unsafe {
                if ptr.is_null() || ptr == self.none_ptr {
                    return Some(());
                }
                let ty = (*ptr).ob_type;
                if ty == &raw mut ffi::PyFloat_Type {
                    let v = ffi::PyFloat_AS_DOUBLE(ptr);
                    out.extend_from_slice(format_f64_py(v, &mut fbuf));
                    Some(())
                } else if ty == &raw mut ffi::PyLong_Type {
                    let n = read_long_direct(ptr)?;
                    out.extend_from_slice(ibuf.format(n).as_bytes());
                    Some(())
                } else if ty == &raw mut ffi::PyUnicode_Type {
                    let DirectStr::Ascii(bytes) = read_unicode_direct(ptr)? else {
                        return None;
                    };
                    out.reserve(bytes.len() * 2 + 2);
                    let cur = out.len();
                    let written = write_quoted_u8_to_u8(out.as_mut_ptr().add(cur), bytes);
                    out.set_len(cur + written);
                    Some(())
                } else if ptr == self.true_ptr {
                    out.extend_from_slice(b"true");
                    Some(())
                } else if ptr == self.false_ptr {
                    out.extend_from_slice(b"false");
                    Some(())
                } else {
                    None
                }
            }
        };

        if let Some(names) = self.names {
            let ncols = names.len();
            for r in start..end {
                if r > 0 {
                    out.extend_from_slice(self.nl);
                }
                let row = self.rows[r];
                let entries = unsafe {
                    let ty = (*row).ob_type;
                    (ty == &raw mut ffi::PyDict_Type || self.frozendict_type == Some(ty))
                        .then(|| dense::entries(row, ncols))
                        .flatten()
                }?;
                for (c, (entry, &expected_key)) in entries.iter().zip(names).enumerate() {
                    if entry.key != expected_key {
                        return None;
                    }
                    if c > 0 {
                        out.extend_from_slice(self.delim);
                    }
                    push_cell(entry.value, &mut out)?;
                }
            }
        } else {
            for r in start..end {
                if r > 0 {
                    out.extend_from_slice(self.nl);
                }
                let items = unsafe { read_sequence_direct(self.rows[r]) }?;
                for (c, &cell) in items.iter().enumerate() {
                    if c > 0 {
                        out.extend_from_slice(self.delim);
                    }
                    push_cell(cell, &mut out)?;
                }
            }
        }
        Some(out)
    }
}

fn sample_has_float(table: &ParallelTable<'_>) -> bool {
    let check_row = |row: Object| -> bool {
        unsafe {
            if let Some(names) = table.names {
                let ty = (*row).ob_type;
                if ty != &raw mut ffi::PyDict_Type && table.frozendict_type != Some(ty) {
                    return false;
                }
                let Some(entries) = dense::entries(row, names.len()) else {
                    return false;
                };
                entries
                    .iter()
                    .any(|e| !e.value.is_null() && (*e.value).ob_type == &raw mut ffi::PyFloat_Type)
            } else {
                let Some(items) = read_sequence_direct(row) else {
                    return false;
                };
                items
                    .iter()
                    .any(|&p| !p.is_null() && (*p).ob_type == &raw mut ffi::PyFloat_Type)
            }
        }
    };
    let limit = table.rows.len().min(4);
    (0..limit).any(|i| check_row(table.rows[i]))
}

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

fn run_write_pass<D: CodeUnitDst>(
    table: &ParallelTable<'_>,
    buf: &mut [D],
    header_keys: Option<&[String]>,
    header_chars: usize,
    ranges: &[(usize, usize)],
    results: &[MeasureResult],
) {
    let (hdr_slice, mut rest) = buf.split_at_mut(header_chars);
    if let Some(keys) = header_keys {
        write_header(hdr_slice, keys, table.delim, table.nl);
    }
    let mut slices: Vec<&mut [D]> = Vec::with_capacity(ranges.len());
    for res in results {
        let (chunk, tail) = rest.split_at_mut(res.chars);
        slices.push(chunk);
        rest = tail;
    }
    debug_assert!(rest.is_empty());

    std::thread::scope(|scope| {
        let mut iter = slices.into_iter().zip(ranges.iter().copied());
        let (first_slice, (first_start, first_end)) = iter.next().unwrap();
        for (chunk_slice, (s, e)) in iter {
            let _ = std::thread::Builder::new().spawn_scoped(scope, move || {
                table.write_chunk(s, e, chunk_slice);
            });
        }
        table.write_chunk(first_start, first_end, first_slice);
    });
}

/// Attempt parallel two-pass direct-to-`PyUnicode` encoding for `stringify_py`.
/// Returns `Ok(Some(py_str))` on success, or `Ok(None)` to fall back cleanly to
/// the general single-threaded encoder.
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
    // Only handle ASCII delimiter/newline and default (no custom) casts.
    if !delimiter.is_ascii() || !newline.is_ascii() {
        return Ok(None);
    }
    if let Some(c) = cast_opt
        && !c.is_none()
        && !c.is_instance_of::<pyo3::types::PyBool>()
    {
        return Ok(None);
    }
    let layout = parse_encode_layout(layout_opt)?;
    if layout == EncodeLayout::Columns {
        return Ok(None);
    }
    if !data.is_exact_instance_of::<PyList>() && !data.is_exact_instance_of::<PyTuple>() {
        return Ok(None);
    }
    let caps = verify_abi(py);
    if !caps.supported {
        return Ok(None);
    }
    let Some(rows) = (unsafe { read_sequence_direct(data.as_ptr()) }) else {
        return Ok(None);
    };
    let total_rows = rows.len();
    if total_rows < MIN_PARALLEL_ROWS {
        return Ok(None);
    }
    let workers = crate::core::worker_budget(MAX_WORKERS, total_rows / MIN_ROWS_PER_WORKER);
    if workers < 2 {
        return Ok(None);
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
            MappingKind::DictSubclass(_) | MappingKind::Mapping(_) => return Ok(None),
        }
        match &header_mode {
            EncodeHeader::Explicit(_) => {
                // Explicit header keys may not match dict key pointers by identity;
                // fall back to single-threaded dict lookup.
                return Ok(None);
            }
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

    let delim = delimiter.as_bytes();
    let nl = newline.as_bytes();
    let frozendict_type = builtin_frozendict
        .as_ref()
        .map(|t| t.as_ptr().cast::<ffi::PyTypeObject>());

    let table = ParallelTable {
        rows,
        names: is_dict_mode.then_some(key_ptrs.as_slice()),
        frozendict_type,
        delim,
        nl,
        none_ptr: unsafe { ffi::Py_None() },
        true_ptr: unsafe { ffi::Py_True() },
        false_ptr: unsafe { ffi::Py_False() },
    };

    // Partition rows evenly across `workers`.
    let mut ranges = Vec::with_capacity(workers);
    let base_chunk = total_rows / workers;
    let extra = total_rows % workers;
    let mut offset = 0usize;
    for w in 0..workers {
        let len = base_chunk + usize::from(w < extra);
        ranges.push((offset, offset + len));
        offset += len;
    }

    // For float-heavy datasets of modest row count, encode each chunk in a
    // single parallel pass so floats are formatted once and scattered PyFloat
    // objects are traversed once, then copy chunks in parallel into PyUnicode.
    if total_rows <= 500_000 && sample_has_float(&table) {
        let (header_chars, header_kind) = match &header_keys_storage {
            Some(keys) => measure_header(keys, delim.len(), nl.len()),
            None => (0, 0),
        };
        if header_kind == 0 {
            // Estimate bytes/row from the first 32 rows so chunk Vecs avoid reallocation.
            let sample_end = total_rows.min(32);
            let sample = table.measure_chunk(0, sample_end);
            let bytes_per_row_hint = if sample.ok && sample_end > 0 {
                (sample.chars / sample_end).saturating_mul(9) / 8 + 8
            } else {
                128
            };
            let mut chunks: Vec<Option<Vec<u8>>> = (0..workers).map(|_| None).collect();
            std::thread::scope(|scope| {
                let mut iter = chunks.iter_mut().zip(ranges.iter().copied());
                let (first_slot, (first_start, first_end)) = iter.next().unwrap();
                for (slot, (s, e)) in iter {
                    let t = &table;
                    let _ = std::thread::Builder::new().spawn_scoped(scope, move || {
                        *slot = t.encode_ascii_chunk_once(s, e, bytes_per_row_hint);
                    });
                }
                *first_slot =
                    table.encode_ascii_chunk_once(first_start, first_end, bytes_per_row_hint);
            });
            if chunks.iter().all(Option::is_some) {
                let total_chars: usize = header_chars
                    + chunks
                        .iter()
                        .map(|c| c.as_ref().unwrap().len())
                        .sum::<usize>();
                let py_str = unsafe { ffi::PyUnicode_New(total_chars as ffi::Py_ssize_t, 0x7f) };
                if py_str.is_null() {
                    return Err(PyErr::fetch(py));
                }
                unsafe {
                    let data_ptr = ffi::PyUnicode_DATA(py_str).cast::<u8>();
                    let dst_all = slice::from_raw_parts_mut(data_ptr, total_chars);
                    let (hdr_slice, mut rest) = dst_all.split_at_mut(header_chars);
                    if let Some(keys) = header_keys_storage.as_deref() {
                        write_header(hdr_slice, keys, delim, nl);
                    }
                    let mut dst_slices: Vec<&mut [u8]> = Vec::with_capacity(workers);
                    for c in &chunks {
                        let (part, tail) = rest.split_at_mut(c.as_ref().unwrap().len());
                        dst_slices.push(part);
                        rest = tail;
                    }
                    std::thread::scope(|scope| {
                        let mut iter = dst_slices.into_iter().zip(chunks);
                        let (first_dst, first_src) = iter.next().unwrap();
                        for (dst, src) in iter {
                            let _ = std::thread::Builder::new().spawn_scoped(scope, move || {
                                let src = src.unwrap();
                                dst.copy_from_slice(&src);
                            });
                        }
                        let first_src = first_src.unwrap();
                        first_dst.copy_from_slice(&first_src);
                    });
                }
                drop(owned_lookup_keys);
                return Ok(Some(unsafe { py_from_owned_ptr(py, py_str) }));
            }
        }
    }

    // Pass 1: measure exact codepoint counts and max PEP 393 kind in parallel.
    let mut results = vec![MeasureResult::default(); workers];
    std::thread::scope(|scope| {
        let mut iter = results.iter_mut().zip(ranges.iter().copied());
        let (first_res, (first_start, first_end)) = iter.next().unwrap();
        for (res_slot, (s, e)) in iter {
            let t = &table;
            let _ = std::thread::Builder::new().spawn_scoped(scope, move || {
                *res_slot = t.measure_chunk(s, e);
            });
        }
        *first_res = table.measure_chunk(first_start, first_end);
    });

    if results.iter().any(|r| !r.ok) {
        return Ok(None);
    }

    let (header_chars, header_kind) = match &header_keys_storage {
        Some(keys) => measure_header(keys, delim.len(), nl.len()),
        None => (0, 0),
    };

    let mut total_chars = header_chars;
    let mut max_kind = header_kind;
    for r in &results {
        total_chars += r.chars;
        if r.max_kind > max_kind {
            max_kind = r.max_kind;
        }
    }

    let maxchar: ffi::Py_UCS4 = match max_kind {
        0 => 0x7f,
        1 => 0xff,
        2 => 0xffff,
        _ => 0x10_ffff,
    };

    // Single exact-size PyUnicode allocation!
    let py_str = unsafe { ffi::PyUnicode_New(total_chars as ffi::Py_ssize_t, maxchar) };
    if py_str.is_null() {
        return Err(PyErr::fetch(py));
    }

    // Pass 2: encode directly into disjoint slices of the PyUnicode backing buffer.
    unsafe {
        let data_ptr = ffi::PyUnicode_DATA(py_str);
        match max_kind {
            0 | 1 => {
                let slice = slice::from_raw_parts_mut(data_ptr.cast::<u8>(), total_chars);
                run_write_pass(
                    &table,
                    slice,
                    header_keys_storage.as_deref(),
                    header_chars,
                    &ranges,
                    &results,
                );
            }
            2 => {
                let slice = slice::from_raw_parts_mut(data_ptr.cast::<u16>(), total_chars);
                run_write_pass(
                    &table,
                    slice,
                    header_keys_storage.as_deref(),
                    header_chars,
                    &ranges,
                    &results,
                );
            }
            _ => {
                let slice = slice::from_raw_parts_mut(data_ptr.cast::<u32>(), total_chars);
                run_write_pass(
                    &table,
                    slice,
                    header_keys_storage.as_deref(),
                    header_chars,
                    &ranges,
                    &results,
                );
            }
        }
    }

    // Keep owned_lookup_keys alive until after Pass 2 finishes.
    drop(owned_lookup_keys);

    Ok(Some(unsafe { py_from_owned_ptr(py, py_str) }))
}
