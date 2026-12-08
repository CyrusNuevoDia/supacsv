use std::borrow::Cow;
use std::collections::HashMap;
use std::ffi::{CString, c_long};
use std::path::PathBuf;
use std::ptr;

use pyo3::ffi;
use pyo3::prelude::*;

use crate::core::cast::{AutoCast, autocast_unquoted};
use crate::core::detect::{detect_delimiter, detect_newline, is_blank_ws, strip_bom};
use crate::core::scanner::{Control, RowSink, parse_whole_bytes};
use crate::core::skip::skip_rows;
use crate::py_util::{OwnedPyVec, new_field_str, new_py_str, py_from_owned_ptr};

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

mod columnar_chunks;
mod field_strings;
pub(crate) mod row_blocks;
pub(crate) mod stream_blocks;
mod worker_strings;

use field_strings::{StringColumnCache, field_bucket, sample_has_repeated_fields};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BlockFlags {
    pub(crate) has_quote: bool,
    pub(crate) has_cr: bool,
    pub(crate) is_ascii: bool,
}

/// Fused single-pass SIMD pre-scan: detects quotes (`"`), carriage returns (`\r`),
/// and non-ASCII bytes in one 64B-stride pass. Lazily allocates/fills `out` on the
/// first non-ASCII byte with 1 bit per 16-byte chunk (4 bits per 64B stride).
/// Pure-ASCII inputs leave `out` empty (zero bitmap memory).
pub(crate) fn prescan_block_16b(bytes: &[u8], out: &mut Vec<u64>) -> BlockFlags {
    out.clear();
    if bytes.is_empty() {
        return BlockFlags {
            has_quote: false,
            has_cr: false,
            is_ascii: true,
        };
    }

    let num_words = bytes.len().div_ceil(16).div_ceil(64);
    let full_blocks = bytes.len() / 64;
    let ptr = bytes.as_ptr();

    let (mut has_quote, mut has_cr) = {
        #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
        unsafe {
            use std::arch::aarch64::{vceqq_u8, vdupq_n_u8, vld1q_u8, vmaxvq_u8, vorrq_u8};
            let v_q = vdupq_n_u8(b'"');
            let v_cr = vdupq_n_u8(b'\r');
            let mut acc_q = vdupq_n_u8(0);
            let mut acc_cr = vdupq_n_u8(0);
            for blk in 0..full_blocks {
                let p = ptr.add(blk * 64);
                let a = vld1q_u8(p);
                let b = vld1q_u8(p.add(16));
                let c = vld1q_u8(p.add(32));
                let d = vld1q_u8(p.add(48));

                acc_q = vorrq_u8(
                    acc_q,
                    vorrq_u8(
                        vorrq_u8(vceqq_u8(a, v_q), vceqq_u8(b, v_q)),
                        vorrq_u8(vceqq_u8(c, v_q), vceqq_u8(d, v_q)),
                    ),
                );
                acc_cr = vorrq_u8(
                    acc_cr,
                    vorrq_u8(
                        vorrq_u8(vceqq_u8(a, v_cr), vceqq_u8(b, v_cr)),
                        vorrq_u8(vceqq_u8(c, v_cr), vceqq_u8(d, v_cr)),
                    ),
                );

                let or_all = vorrq_u8(vorrq_u8(a, b), vorrq_u8(c, d));
                if (vmaxvq_u8(or_all) & 0x80) != 0 {
                    if out.is_empty() {
                        out.resize(num_words, 0);
                    }
                    let mut nibble = 0u64;
                    if (vmaxvq_u8(a) & 0x80) != 0 {
                        nibble |= 1;
                    }
                    if (vmaxvq_u8(b) & 0x80) != 0 {
                        nibble |= 2;
                    }
                    if (vmaxvq_u8(c) & 0x80) != 0 {
                        nibble |= 4;
                    }
                    if (vmaxvq_u8(d) & 0x80) != 0 {
                        nibble |= 8;
                    }
                    out[blk >> 4] |= nibble << ((blk & 15) << 2);
                }
            }
            (vmaxvq_u8(acc_q) != 0, vmaxvq_u8(acc_cr) != 0)
        }
        #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
        unsafe {
            use std::arch::x86_64::{
                _mm256_cmpeq_epi8, _mm256_loadu_si256, _mm256_movemask_epi8, _mm256_or_si256,
                _mm256_set1_epi8, _mm256_setzero_si256,
            };
            let v_q = _mm256_set1_epi8(b'"' as i8);
            let v_cr = _mm256_set1_epi8(b'\r' as i8);
            let mut acc_q = _mm256_setzero_si256();
            let mut acc_cr = _mm256_setzero_si256();
            for blk in 0..full_blocks {
                let p = ptr.add(blk * 64);
                let lo = _mm256_loadu_si256(p.cast());
                let hi = _mm256_loadu_si256(p.add(32).cast());

                acc_q = _mm256_or_si256(
                    acc_q,
                    _mm256_or_si256(_mm256_cmpeq_epi8(lo, v_q), _mm256_cmpeq_epi8(hi, v_q)),
                );
                acc_cr = _mm256_or_si256(
                    acc_cr,
                    _mm256_or_si256(_mm256_cmpeq_epi8(lo, v_cr), _mm256_cmpeq_epi8(hi, v_cr)),
                );

                let or_all = _mm256_or_si256(lo, hi);
                if _mm256_movemask_epi8(or_all) != 0 {
                    if out.is_empty() {
                        out.resize(num_words, 0);
                    }
                    let m_lo = _mm256_movemask_epi8(lo) as u32;
                    let m_hi = _mm256_movemask_epi8(hi) as u32;
                    let mut nibble = 0u64;
                    if (m_lo & 0xFFFF) != 0 {
                        nibble |= 1;
                    }
                    if (m_lo >> 16) != 0 {
                        nibble |= 2;
                    }
                    if (m_hi & 0xFFFF) != 0 {
                        nibble |= 4;
                    }
                    if (m_hi >> 16) != 0 {
                        nibble |= 8;
                    }
                    out[blk >> 4] |= nibble << ((blk & 15) << 2);
                }
            }
            (
                _mm256_movemask_epi8(acc_q) != 0,
                _mm256_movemask_epi8(acc_cr) != 0,
            )
        }
        #[cfg(all(target_arch = "x86_64", not(target_feature = "avx2")))]
        unsafe {
            use std::arch::x86_64::{
                _mm_cmpeq_epi8, _mm_loadu_si128, _mm_movemask_epi8, _mm_or_si128, _mm_set1_epi8,
                _mm_setzero_si128,
            };
            let v_q = _mm_set1_epi8(b'"' as i8);
            let v_cr = _mm_set1_epi8(b'\r' as i8);
            let mut acc_q = _mm_setzero_si128();
            let mut acc_cr = _mm_setzero_si128();
            for blk in 0..full_blocks {
                let p = ptr.add(blk * 64);
                let a = _mm_loadu_si128(p.cast());
                let b = _mm_loadu_si128(p.add(16).cast());
                let c = _mm_loadu_si128(p.add(32).cast());
                let d = _mm_loadu_si128(p.add(48).cast());

                acc_q = _mm_or_si128(
                    acc_q,
                    _mm_or_si128(
                        _mm_or_si128(_mm_cmpeq_epi8(a, v_q), _mm_cmpeq_epi8(b, v_q)),
                        _mm_or_si128(_mm_cmpeq_epi8(c, v_q), _mm_cmpeq_epi8(d, v_q)),
                    ),
                );
                acc_cr = _mm_or_si128(
                    acc_cr,
                    _mm_or_si128(
                        _mm_or_si128(_mm_cmpeq_epi8(a, v_cr), _mm_cmpeq_epi8(b, v_cr)),
                        _mm_or_si128(_mm_cmpeq_epi8(c, v_cr), _mm_cmpeq_epi8(d, v_cr)),
                    ),
                );

                let or_all = _mm_or_si128(_mm_or_si128(a, b), _mm_or_si128(c, d));
                if _mm_movemask_epi8(or_all) != 0 {
                    if out.is_empty() {
                        out.resize(num_words, 0);
                    }
                    let mut nibble = 0u64;
                    if _mm_movemask_epi8(a) != 0 {
                        nibble |= 1;
                    }
                    if _mm_movemask_epi8(b) != 0 {
                        nibble |= 2;
                    }
                    if _mm_movemask_epi8(c) != 0 {
                        nibble |= 4;
                    }
                    if _mm_movemask_epi8(d) != 0 {
                        nibble |= 8;
                    }
                    out[blk >> 4] |= nibble << ((blk & 15) << 2);
                }
            }
            (
                _mm_movemask_epi8(acc_q) != 0,
                _mm_movemask_epi8(acc_cr) != 0,
            )
        }
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        unsafe {
            use core::arch::wasm32::{u8x16_bitmask, u8x16_eq, u8x16_splat, v128_load, v128_or};
            let v_q = u8x16_splat(b'"');
            let v_cr = u8x16_splat(b'\r');
            let mut acc_q = u8x16_splat(0);
            let mut acc_cr = u8x16_splat(0);
            for blk in 0..full_blocks {
                let p = ptr.add(blk * 64);
                let a = v128_load(p.cast());
                let b = v128_load(p.add(16).cast());
                let c = v128_load(p.add(32).cast());
                let d = v128_load(p.add(48).cast());

                acc_q = v128_or(
                    acc_q,
                    v128_or(
                        v128_or(u8x16_eq(a, v_q), u8x16_eq(b, v_q)),
                        v128_or(u8x16_eq(c, v_q), u8x16_eq(d, v_q)),
                    ),
                );
                acc_cr = v128_or(
                    acc_cr,
                    v128_or(
                        v128_or(u8x16_eq(a, v_cr), u8x16_eq(b, v_cr)),
                        v128_or(u8x16_eq(c, v_cr), u8x16_eq(d, v_cr)),
                    ),
                );

                let or_all = v128_or(v128_or(a, b), v128_or(c, d));
                if u8x16_bitmask(or_all) != 0 {
                    if out.is_empty() {
                        out.resize(num_words, 0);
                    }
                    let mut nibble = 0u64;
                    if u8x16_bitmask(a) != 0 {
                        nibble |= 1;
                    }
                    if u8x16_bitmask(b) != 0 {
                        nibble |= 2;
                    }
                    if u8x16_bitmask(c) != 0 {
                        nibble |= 4;
                    }
                    if u8x16_bitmask(d) != 0 {
                        nibble |= 8;
                    }
                    out[blk >> 4] |= nibble << ((blk & 15) << 2);
                }
            }
            (u8x16_bitmask(acc_q) != 0, u8x16_bitmask(acc_cr) != 0)
        }
        #[cfg(not(any(
            all(target_arch = "aarch64", target_feature = "neon"),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        )))]
        unsafe {
            #[inline(always)]
            fn swar_has_byte(word: u64, byte: u8) -> u64 {
                let x = word ^ u64::from_ne_bytes([byte; 8]);
                x.wrapping_sub(0x0101_0101_0101_0101) & !x & 0x8080_8080_8080_8080
            }
            let mut acc_q = 0u64;
            let mut acc_cr = 0u64;
            for blk in 0..full_blocks {
                let p = ptr.add(blk * 64);
                let mut nibble = 0u64;
                for sub in 0..4usize {
                    let w0 = p.add(sub * 16).cast::<u64>().read_unaligned();
                    let w1 = p.add(sub * 16 + 8).cast::<u64>().read_unaligned();
                    acc_q |= swar_has_byte(w0, b'"') | swar_has_byte(w1, b'"');
                    acc_cr |= swar_has_byte(w0, b'\r') | swar_has_byte(w1, b'\r');
                    if ((w0 | w1) & 0x8080_8080_8080_8080) != 0 {
                        nibble |= 1u64 << sub;
                    }
                }
                if nibble != 0 {
                    if out.is_empty() {
                        out.resize(num_words, 0);
                    }
                    out[blk >> 4] |= nibble << ((blk & 15) << 2);
                }
            }
            (acc_q != 0, acc_cr != 0)
        }
    };

    let tail_start = full_blocks * 64;
    for (i, &byte) in bytes[tail_start..].iter().enumerate() {
        has_quote |= byte == b'"';
        has_cr |= byte == b'\r';
        if byte >= 0x80 {
            if out.is_empty() {
                out.resize(num_words, 0);
            }
            let chunk16 = (tail_start + i) >> 4;
            out[chunk16 >> 6] |= 1u64 << (chunk16 & 63);
        }
    }

    BlockFlags {
        has_quote,
        has_cr,
        is_ascii: out.is_empty(),
    }
}

/// Returns `true` iff every 16-byte stride intersecting `[start, end)` is pure ASCII.
#[inline(always)]
pub(crate) fn is_range_ascii(bits: &[u64], start: usize, end: usize) -> bool {
    if start >= end {
        return true;
    }
    let b0 = start >> 4;
    let b1 = (end - 1) >> 4;
    if b0 == b1 {
        return ((bits[b0 >> 6] >> (b0 & 63)) & 1) == 0;
    }
    let w0 = b0 >> 6;
    let w1 = b1 >> 6;
    if w0 == w1 {
        let shift = b0 & 63;
        let count = b1 - b0 + 1;
        let mask = if count == 64 {
            u64::MAX
        } else {
            ((1u64 << count) - 1) << shift
        };
        return (bits[w0] & mask) == 0;
    }
    let first_mask = u64::MAX << (b0 & 63);
    if (bits[w0] & first_mask) != 0 {
        return false;
    }
    for &w in &bits[w0 + 1..w1] {
        if w != 0 {
            return false;
        }
    }
    let last_bits = (b1 & 63) + 1;
    let last_mask = if last_bits == 64 {
        u64::MAX
    } else {
        (1u64 << last_bits) - 1
    };
    (bits[w1] & last_mask) == 0
}

// ---------------------------------------------------------------------------
// Python FFI / buffer / cast / frozen-dict helpers
// ---------------------------------------------------------------------------

#[inline(always)]
pub(crate) unsafe fn py_from_borrowed_ptr(py: Python<'_>, ptr: *mut ffi::PyObject) -> Py<PyAny> {
    unsafe { Bound::from_borrowed_ptr(py, ptr).unbind() }
}

#[inline(always)]
pub(crate) unsafe fn set_list_item_unchecked(
    list: *mut ffi::PyObject,
    idx: usize,
    item: *mut ffi::PyObject,
) {
    unsafe {
        ffi::PyList_SET_ITEM(list, idx as ffi::Py_ssize_t, item);
    }
}

#[inline(always)]
pub(crate) unsafe fn set_tuple_item_unchecked(
    tuple: *mut ffi::PyObject,
    idx: usize,
    item: *mut ffi::PyObject,
) {
    unsafe {
        ffi::PyTuple_SET_ITEM(tuple, idx as ffi::Py_ssize_t, item);
    }
}

#[inline(always)]
pub(crate) unsafe fn set_seq_item_unchecked(
    seq: *mut ffi::PyObject,
    idx: usize,
    item: *mut ffi::PyObject,
    frozen: bool,
) {
    if frozen {
        unsafe { set_tuple_item_unchecked(seq, idx, item) };
    } else {
        unsafe { set_list_item_unchecked(seq, idx, item) };
    }
}

#[inline]
pub(crate) unsafe fn drain_to_py_tuple_ptr(
    vec: &mut OwnedPyVec,
    py: Python<'_>,
) -> PyResult<*mut ffi::PyObject> {
    let len = vec.items.len();
    let tuple = unsafe { ffi::PyTuple_New(len as ffi::Py_ssize_t) };
    if tuple.is_null() {
        return Err(PyErr::fetch(py));
    }
    for (i, ptr) in vec.items.drain(..).enumerate() {
        unsafe { set_tuple_item_unchecked(tuple, i, ptr) };
    }
    Ok(tuple)
}

#[inline]
#[allow(dead_code)]
pub(crate) unsafe fn drain_to_py_tuple(
    vec: &mut OwnedPyVec,
    py: Python<'_>,
) -> PyResult<Py<PyAny>> {
    let tuple = unsafe { drain_to_py_tuple_ptr(vec, py)? };
    Ok(unsafe { py_from_owned_ptr(py, tuple) })
}

/// Build the header table once so each row can copy its finalized dict layout.
pub(crate) unsafe fn new_row_template(
    py: Python<'_>,
    keys: impl Iterator<Item = *mut ffi::PyObject>,
) -> PyResult<Py<PyAny>> {
    let template = pyo3::types::PyDict::new(py);
    for key in keys {
        if unsafe { ffi::PyDict_SetItem(template.as_ptr(), key, ffi::Py_None()) } != 0 {
            return Err(PyErr::fetch(py));
        }
    }
    Ok(template.into_any().unbind())
}

#[inline(always)]
pub(crate) fn new_py_none(py: Python<'_>) -> *mut ffi::PyObject {
    py.None().into_ptr()
}

#[inline(always)]
pub(crate) unsafe fn new_py_str_hashed(
    py: Python<'_>,
    bytes: &[u8],
) -> PyResult<*mut ffi::PyObject> {
    let obj = unsafe { new_py_str(py, bytes)? };
    if unsafe { ffi::PyObject_Hash(obj) } == -1 {
        unsafe { ffi::Py_DECREF(obj) };
        return Err(PyErr::fetch(py));
    }
    Ok(obj)
}

#[inline(always)]
pub(crate) unsafe fn new_py_bool(val: bool) -> *mut ffi::PyObject {
    unsafe { ffi::PyBool_FromLong(c_long::from(val)) }
}

#[inline(always)]
pub(crate) unsafe fn new_py_i64(py: Python<'_>, val: i64) -> PyResult<*mut ffi::PyObject> {
    let obj = unsafe { ffi::PyLong_FromLongLong(val) };
    if obj.is_null() {
        return Err(PyErr::fetch(py));
    }
    Ok(obj)
}

#[inline(never)]
pub(crate) unsafe fn new_py_bigint(py: Python<'_>, bytes: &[u8]) -> PyResult<*mut ffi::PyObject> {
    let cstr =
        CString::new(bytes).map_err(|e| pyo3::exceptions::PyValueError::new_err(e.to_string()))?;
    let obj = unsafe { ffi::PyLong_FromString(cstr.as_ptr(), ptr::null_mut(), 10) };
    if obj.is_null() {
        return Err(PyErr::fetch(py));
    }
    Ok(obj)
}

#[inline(always)]
pub(crate) unsafe fn new_py_f64(py: Python<'_>, val: f64) -> PyResult<*mut ffi::PyObject> {
    let obj = unsafe { ffi::PyFloat_FromDouble(val) };
    if obj.is_null() {
        return Err(PyErr::fetch(py));
    }
    Ok(obj)
}

#[inline(always)]
pub(crate) unsafe fn cast_cell_with(
    py: Python<'_>,
    bytes: &[u8],
    quoted: bool,
    cast_auto: bool,
    string: impl FnOnce(&[u8]) -> PyResult<*mut ffi::PyObject>,
) -> PyResult<*mut ffi::PyObject> {
    if !cast_auto || quoted {
        return string(bytes);
    }
    match autocast_unquoted(bytes) {
        AutoCast::Empty => unsafe { new_py_str(py, b"") },
        AutoCast::Int(v) => unsafe { new_py_i64(py, v) },
        AutoCast::BigInt(b) => unsafe { new_py_bigint(py, b) },
        AutoCast::Float(v) => unsafe { new_py_f64(py, v) },
        AutoCast::Bool(v) => Ok(unsafe { new_py_bool(v) }),
        AutoCast::Str(b) => string(b),
    }
}

pub(crate) enum CompiledCast {
    Str,
    Number,
    Int,
    Float,
    Bool,
    Custom(Py<PyAny>),
}

pub(crate) fn compile_parse_casts(
    py: Python<'_>,
    cast_obj: &Bound<'_, PyAny>,
) -> PyResult<(bool, Option<Vec<CompiledCast>>)> {
    if cast_obj.is_instance_of::<pyo3::types::PyBool>() {
        return Ok((cast_obj.extract::<bool>()?, None));
    }
    if cast_obj.is_instance_of::<pyo3::types::PyString>()
        || cast_obj.is_instance_of::<pyo3::types::PyBytes>()
    {
        return Err(pyo3::exceptions::PyTypeError::new_err(
            "cast must be a bool or sequence of cast types/callables",
        ));
    }
    if let Ok(seq) = cast_obj.cast::<pyo3::types::PySequence>() {
        let len = seq.len()?;
        let mut out = Vec::with_capacity(len);
        let builtins = py.import("builtins")?;
        let py_str_type = builtins.getattr("str")?;
        let py_int_type = builtins.getattr("int")?;
        let py_float_type = builtins.getattr("float")?;
        let py_bool_type = builtins.getattr("bool")?;

        for i in 0..len {
            let item = seq.get_item(i)?;
            if let Ok(name) = item.extract::<String>() {
                match name.to_ascii_lowercase().as_str() {
                    "str" | "string" => out.push(CompiledCast::Str),
                    "number" => out.push(CompiledCast::Number),
                    "int" | "integer" => out.push(CompiledCast::Int),
                    "float" => out.push(CompiledCast::Float),
                    "bool" | "boolean" => out.push(CompiledCast::Bool),
                    _ => {
                        return Err(pyo3::exceptions::PyValueError::new_err(format!(
                            "Unknown cast type: {name}"
                        )));
                    }
                }
            } else if item.is(&py_str_type) {
                out.push(CompiledCast::Str);
            } else if item.is(&py_int_type)
                || item.is(&py_float_type)
                || item.is(&py_bool_type)
                || item.is_callable()
            {
                out.push(CompiledCast::Custom(item.unbind()));
            } else {
                out.push(CompiledCast::Str);
            }
        }
        return Ok((false, Some(out)));
    }
    Err(pyo3::exceptions::PyTypeError::new_err(
        "cast must be a bool or sequence of cast types/callables",
    ))
}

#[inline]
pub(crate) unsafe fn apply_compiled_cast(
    py: Python<'_>,
    cast: &CompiledCast,
    bytes: &[u8],
) -> PyResult<*mut ffi::PyObject> {
    match cast {
        CompiledCast::Str => unsafe { new_py_str(py, bytes) },
        CompiledCast::Number => {
            if bytes.is_empty() {
                return unsafe { new_py_i64(py, 0) };
            }
            match autocast_unquoted(bytes) {
                AutoCast::Int(v) => unsafe { new_py_i64(py, v) },
                AutoCast::BigInt(b) => unsafe { new_py_bigint(py, b) },
                AutoCast::Float(v) => unsafe { new_py_f64(py, v) },
                _ => {
                    let s = unsafe { py_from_owned_ptr(py, new_py_str(py, bytes)?) };
                    let float_val = py
                        .import("builtins")?
                        .getattr("float")?
                        .call1((s.bind(py),))?;
                    Ok(float_val.into_ptr())
                }
            }
        }
        CompiledCast::Int => {
            if bytes.is_empty() {
                return unsafe { new_py_i64(py, 0) };
            }
            let s = unsafe { py_from_owned_ptr(py, new_py_str(py, bytes)?) };
            let res = py
                .import("builtins")?
                .getattr("int")?
                .call1((s.bind(py),))?;
            Ok(res.into_ptr())
        }
        CompiledCast::Float => {
            if bytes.is_empty() {
                return unsafe { new_py_f64(py, 0.0) };
            }
            let s = unsafe { py_from_owned_ptr(py, new_py_str(py, bytes)?) };
            let res = py
                .import("builtins")?
                .getattr("float")?
                .call1((s.bind(py),))?;
            Ok(res.into_ptr())
        }
        CompiledCast::Bool => {
            let b = !(bytes.is_empty() || bytes == b"false" || bytes == b"0");
            Ok(unsafe { new_py_bool(b) })
        }
        CompiledCast::Custom(func) => {
            let s = unsafe { py_from_owned_ptr(py, new_py_str(py, bytes)?) };
            let res = func.bind(py).call1((s.bind(py),))?;
            Ok(res.into_ptr())
        }
    }
}

/// Extract UTF-8 `&[u8]` from a Python `str` zero-copy when valid UTF-8, or return `Cow::Owned` if lone surrogates exist.
#[inline]
pub(crate) fn py_str_as_bytes<'a>(
    s: &'a Bound<'_, pyo3::types::PyString>,
) -> PyResult<Cow<'a, [u8]>> {
    let mut len: ffi::Py_ssize_t = 0;
    let ptr = unsafe { ffi::PyUnicode_AsUTF8AndSize(s.as_ptr(), &mut len) };
    if !ptr.is_null() {
        let slice = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
        return Ok(Cow::Borrowed(slice));
    }
    unsafe { ffi::PyErr_Clear() };
    let encoded = s.call_method1("encode", ("utf-8", "surrogatepass"))?;
    let b = encoded.cast::<pyo3::types::PyBytes>()?;
    Ok(Cow::Owned(b.as_bytes().to_vec()))
}

pub(crate) enum VecOrBorrowed {
    PyBytes {
        ptr: *const u8,
        len: usize,
    },
    Buffer {
        _buf: pyo3::buffer::PyBuffer<u8>,
        ptr: *const u8,
        len: usize,
    },
    Owned(Vec<u8>),
}

impl VecOrBorrowed {
    #[inline]
    pub(crate) fn as_slice(&self) -> &[u8] {
        match self {
            VecOrBorrowed::PyBytes { ptr, len } | VecOrBorrowed::Buffer { ptr, len, .. } => {
                if *len == 0 {
                    &[]
                } else {
                    unsafe { std::slice::from_raw_parts(*ptr, *len) }
                }
            }
            VecOrBorrowed::Owned(v) => v.as_slice(),
        }
    }

    #[inline]
    pub(crate) fn is_immutable(&self) -> bool {
        matches!(
            self,
            VecOrBorrowed::PyBytes { .. } | VecOrBorrowed::Owned(_)
        )
    }
}

#[inline]
const fn is_free_threaded() -> bool {
    std::mem::size_of::<ffi::PyObject>() != 2 * std::mem::size_of::<usize>()
}

/// Extract contiguous `&[u8]` or owned `Vec<u8>` from any buffer-protocol object (`bytes`, `bytearray`, `memoryview`, etc.).
///
/// Mutable `bytearray` and non-readonly buffers are copied upfront into an owned `Vec<u8>` so
/// free-threaded CPython (`3.14t` / `3.15t`) never holds raw pointers across `py.detach` or
/// worker threads while another Python thread mutates or resizes the source buffer. On
/// free-threaded builds, all `PyBuffer` views (including readonly views that may alias a
/// mutable exporter such as `memoryview(bytearray).toreadonly()`) are copied upfront too.
pub(crate) fn extract_buffer_bytes(obj: &Bound<'_, PyAny>) -> PyResult<VecOrBorrowed> {
    if let Ok(b) = obj.cast::<pyo3::types::PyBytes>() {
        let slice = b.as_bytes();
        return Ok(VecOrBorrowed::PyBytes {
            ptr: slice.as_ptr(),
            len: slice.len(),
        });
    }
    if let Ok(ba) = obj.cast::<pyo3::types::PyByteArray>() {
        let vec = pyo3::sync::critical_section::with_critical_section(ba, || unsafe {
            ba.as_bytes().to_vec()
        });
        return Ok(VecOrBorrowed::Owned(vec));
    }
    if let Ok(buf) = pyo3::buffer::PyBuffer::<u8>::get(obj) {
        if is_free_threaded() || !buf.readonly() || !buf.is_c_contiguous() {
            let vec = buf.to_vec(obj.py())?;
            return Ok(VecOrBorrowed::Owned(vec));
        }
        let len = buf.item_count();
        let ptr = buf.buf_ptr() as *const u8;
        return Ok(VecOrBorrowed::Buffer {
            _buf: buf,
            ptr,
            len,
        });
    }
    Err(pyo3::exceptions::PyTypeError::new_err(
        "Incompatible format!",
    ))
}

type PyFrozenDictNewFn = unsafe extern "C" fn(*mut ffi::PyObject) -> *mut ffi::PyObject;

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn resolve_py_frozendict_new() -> Option<PyFrozenDictNewFn> {
    use std::ffi::{c_char, c_void};
    use std::sync::OnceLock;

    unsafe extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    static CACHED: OnceLock<Option<PyFrozenDictNewFn>> = OnceLock::new();
    *CACHED.get_or_init(|| {
        #[cfg(target_os = "macos")]
        let handle = (-2isize) as *mut c_void;
        #[cfg(target_os = "linux")]
        let handle = std::ptr::null_mut();

        let sym = unsafe { dlsym(handle, c"PyFrozenDict_New".as_ptr()) };
        if sym.is_null() {
            None
        } else {
            Some(unsafe { std::mem::transmute::<*mut c_void, PyFrozenDictNewFn>(sym) })
        }
    })
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn resolve_py_frozendict_new() -> Option<PyFrozenDictNewFn> {
    None
}

/// Resolves the `frozendict` constructor once per parse call:
/// - Python 3.15+: native PEP 814 `builtins.frozendict` (via `PyFrozenDict_New` C API when available)
/// - Python < 3.15: optional `frozendict.frozendict` if installed, else `None` (falls back to `dict`)
pub(crate) struct FrozenDictFactory {
    cls: Py<PyAny>,
    new_fn: Option<PyFrozenDictNewFn>,
}

impl FrozenDictFactory {
    pub(crate) fn resolve(py: Python<'_>, frozen: bool) -> PyResult<Option<Self>> {
        if !frozen {
            return Ok(None);
        }
        let v = py.version_info();
        if (v.major, v.minor) >= (3, 15) {
            let cls = py.import("builtins")?.getattr("frozendict")?.unbind();
            return Ok(Some(Self {
                cls,
                new_fn: resolve_py_frozendict_new(),
            }));
        }
        match py.import("frozendict") {
            Ok(m) => Ok(Some(Self {
                cls: m.getattr("frozendict")?.unbind(),
                new_fn: None,
            })),
            Err(err) if err.is_instance_of::<pyo3::exceptions::PyImportError>(py) => Ok(None),
            Err(err) => Err(err),
        }
    }

    #[allow(dead_code)]
    pub(crate) fn clone_ref(&self, py: Python<'_>) -> Self {
        Self {
            cls: self.cls.clone_ref(py),
            new_fn: self.new_fn,
        }
    }

    /// Consumes an owned `*mut ffi::PyObject` dict pointer and returns an owned `frozendict`
    /// pointer. Always decrefs `dict_ptr`, including on error.
    #[inline(always)]
    pub(crate) unsafe fn freeze_dict(
        &self,
        py: Python<'_>,
        dict_ptr: *mut ffi::PyObject,
    ) -> PyResult<*mut ffi::PyObject> {
        let frozen = if let Some(f) = self.new_fn {
            unsafe { f(dict_ptr) }
        } else {
            unsafe { ffi::PyObject_CallOneArg(self.cls.as_ptr(), dict_ptr) }
        };
        unsafe { ffi::Py_DECREF(dict_ptr) };
        if frozen.is_null() {
            return Err(PyErr::fetch(py));
        }
        Ok(frozen)
    }

    /// Creates an owned `frozendict` from a borrowed `dict` pointer without consuming it.
    #[inline(always)]
    pub(crate) unsafe fn freeze_borrowed(
        &self,
        py: Python<'_>,
        dict_ptr: *mut ffi::PyObject,
    ) -> PyResult<*mut ffi::PyObject> {
        let frozen = if let Some(f) = self.new_fn {
            unsafe { f(dict_ptr) }
        } else {
            unsafe { ffi::PyObject_CallOneArg(self.cls.as_ptr(), dict_ptr) }
        };
        if frozen.is_null() {
            return Err(PyErr::fetch(py));
        }
        Ok(frozen)
    }
}

pub enum HeaderMode {
    None,
    Auto,
    Explicit(Vec<Vec<u8>>),
}

impl HeaderMode {
    pub fn has_header(&self) -> bool {
        !matches!(self, HeaderMode::None)
    }
}

pub struct ColumnProjection {
    pub names: Vec<Vec<u8>>,
    pub source_indices: Vec<Option<usize>>,
    pub keep_mask: Vec<bool>,
    pub max_source_index: Option<usize>,
}

impl ColumnProjection {
    pub fn from_headers(headers: &[Vec<u8>], requested: &[Vec<u8>]) -> Self {
        let mut idx_map: HashMap<&[u8], usize> = HashMap::with_capacity(headers.len());
        for (i, h) in headers.iter().enumerate() {
            // Match JS `headerIndex.set(headers[i], i)`: later duplicate wins.
            idx_map.insert(h.as_slice(), i);
        }

        let mut source_indices = Vec::with_capacity(requested.len());
        let mut keep_mask = vec![false; headers.len()];
        let mut max_source_index: Option<usize> = None;

        for name in requested {
            if let Some(&idx) = idx_map.get(name.as_slice()) {
                source_indices.push(Some(idx));
                keep_mask[idx] = true;
                max_source_index = Some(match max_source_index {
                    Some(cur) => cur.max(idx),
                    None => idx,
                });
            } else {
                source_indices.push(None);
            }
        }

        Self {
            names: requested.to_vec(),
            source_indices,
            keep_mask,
            max_source_index,
        }
    }
}

pub fn parse_header_mode(header_obj: Option<&Bound<'_, PyAny>>) -> PyResult<HeaderMode> {
    match header_obj {
        None => Ok(HeaderMode::Auto),
        Some(obj) => {
            if obj.is_instance_of::<pyo3::types::PyBool>() {
                if obj.extract::<bool>()? {
                    Ok(HeaderMode::Auto)
                } else {
                    Ok(HeaderMode::None)
                }
            } else if obj.is_instance_of::<pyo3::types::PyString>()
                || obj.is_instance_of::<pyo3::types::PyBytes>()
            {
                Err(pyo3::exceptions::PyTypeError::new_err(
                    "header must be a bool or sequence of strings",
                ))
            } else if let Ok(seq) = obj.cast::<pyo3::types::PySequence>() {
                let len = seq.len()?;
                let mut names = Vec::with_capacity(len);
                for i in 0..len {
                    let s = seq.get_item(i)?.extract::<String>()?;
                    names.push(s.into_bytes());
                }
                Ok(HeaderMode::Explicit(names))
            } else {
                Err(pyo3::exceptions::PyTypeError::new_err(
                    "header must be a bool or sequence of strings",
                ))
            }
        }
    }
}

pub fn parse_columns_opt(columns_obj: Option<&Bound<'_, PyAny>>) -> PyResult<Option<Vec<Vec<u8>>>> {
    match columns_obj {
        None => Ok(None),
        Some(obj) if obj.is_none() => Ok(None),
        Some(obj) => {
            if obj.is_instance_of::<pyo3::types::PyString>()
                || obj.is_instance_of::<pyo3::types::PyBytes>()
            {
                return Err(pyo3::exceptions::PyTypeError::new_err(
                    "columns must be a sequence of strings",
                ));
            }
            let seq = obj.cast::<pyo3::types::PySequence>().map_err(|_| {
                pyo3::exceptions::PyTypeError::new_err("columns must be a sequence of strings")
            })?;
            let len = seq.len()?;
            let mut out = Vec::with_capacity(len);
            for i in 0..len {
                let s = seq.get_item(i)?.extract::<String>()?;
                out.push(s.into_bytes());
            }
            Ok(Some(out))
        }
    }
}

/// Headerless text rows need no projection, casting, or dictionary construction.
struct RawRows<'py> {
    source_is_ascii: bool,
    frozen: bool,
    py: Python<'py>,
    row: OwnedPyVec,
    rows: OwnedPyVec,
    limit: Option<usize>,
}

impl RowSink for RawRows<'_> {
    type Error = PyErr;

    fn need_header(&self) -> bool {
        false
    }
    fn keep_col(&self, _col: usize) -> bool {
        true
    }
    fn max_keep_col(&self) -> Option<usize> {
        None
    }
    fn begin_row(&mut self) -> PyResult<()> {
        Ok(())
    }

    #[inline]
    fn cell(&mut self, _col: usize, bytes: &[u8], _quoted: bool) -> PyResult<()> {
        self.row
            .push(unsafe { new_field_str(self.py, bytes, self.source_is_ascii)? });
        Ok(())
    }

    #[inline]
    fn end_row(&mut self, _cols_seen: usize) -> PyResult<Control> {
        let ptr = if self.frozen {
            unsafe { drain_to_py_tuple_ptr(&mut self.row, self.py)? }
        } else {
            unsafe { self.row.drain_to_py_list(self.py)? }.into_ptr()
        };
        self.rows.push(ptr);
        Ok(if self.limit == Some(self.rows.items.len()) {
            Control::Stop
        } else {
            Control::Continue
        })
    }
}

/// Fast row-oriented `RowSink` building raw `*mut PyObject` dicts, frozendicts, lists, or tuples directly via CPython C-API.
pub struct PyRowSink<'py, const CACHE: bool> {
    py: Python<'py>,
    string_columns: Vec<StringColumnCache>,
    has_header: bool,
    need_header: bool,
    cast_auto: bool,
    source_is_ascii: bool,
    frozen: bool,
    frozen_dict: Option<FrozenDictFactory>,
    compiled_casts: Option<Vec<CompiledCast>>,
    requested_columns: Option<Vec<Vec<u8>>>,
    limit: Option<usize>,

    headers: Vec<Vec<u8>>,
    header_keys: OwnedPyVec,
    projection: Option<ColumnProjection>,
    proj_keys: OwnedPyVec,

    // For array mode (`has_header == false`) or projected/custom dict mode:
    cur_cells: OwnedPyVec,
    // For direct unprojected dict mode:
    cur_dict: *mut ffi::PyObject,
    use_template: bool,
    dict_template: Option<Py<PyAny>>,

    pub rows: OwnedPyVec,
    emitted: usize,
}

impl<'py, const CACHE: bool> PyRowSink<'py, CACHE> {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        py: Python<'py>,
        header_mode: HeaderMode,
        cast_auto: bool,
        compiled_casts: Option<Vec<CompiledCast>>,
        requested_columns: Option<Vec<Vec<u8>>>,
        limit: Option<usize>,
        est_rows: usize,
        frozen: bool,
        frozen_dict: Option<FrozenDictFactory>,
    ) -> PyResult<Self> {
        let has_header = header_mode.has_header();
        let req_cols = if has_header { requested_columns } else { None };
        let mut sink = Self {
            py,
            string_columns: Vec::new(),
            has_header,
            need_header: matches!(header_mode, HeaderMode::Auto),
            cast_auto,
            source_is_ascii: false,
            frozen,
            frozen_dict,
            compiled_casts,
            requested_columns: req_cols,
            limit,
            headers: Vec::new(),
            header_keys: OwnedPyVec::with_capacity(0),
            projection: None,
            proj_keys: OwnedPyVec::with_capacity(0),
            cur_cells: OwnedPyVec::with_capacity(16),
            cur_dict: std::ptr::null_mut(),
            use_template: est_rows > 16 && limit != Some(1),
            dict_template: None,
            rows: OwnedPyVec::with_capacity(est_rows),
            emitted: 0,
        };

        if let HeaderMode::Explicit(hdrs) = header_mode {
            sink.init_headers(hdrs)?;
        }
        Ok(sink)
    }

    pub fn init_headers(&mut self, hdrs: Vec<Vec<u8>>) -> PyResult<()> {
        let py = self.py;
        self.headers = hdrs;
        if let Some(ref req) = self.requested_columns {
            let proj = ColumnProjection::from_headers(&self.headers, req);
            let mut pkeys = OwnedPyVec::with_capacity(proj.names.len());
            for name in &proj.names {
                pkeys.push(unsafe { new_py_str_hashed(py, name)? });
            }
            self.proj_keys = pkeys;
            self.projection = Some(proj);
        } else {
            let mut hkeys = OwnedPyVec::with_capacity(self.headers.len());
            for name in &self.headers {
                hkeys.push(unsafe { new_py_str_hashed(py, name)? });
            }
            if self.use_template {
                self.dict_template =
                    Some(unsafe { new_row_template(py, hkeys.items.iter().copied())? });
            }
            self.header_keys = hkeys;
        }
        self.need_header = false;
        Ok(())
    }

    #[inline]
    pub fn take_all(&mut self) -> PyResult<Py<PyAny>> {
        unsafe { self.rows.drain_to_py_list(self.py) }
    }

    pub fn headers_snapshot(&self) -> Vec<Vec<u8>> {
        self.headers.clone()
    }

    #[inline]
    fn cast_cell(
        &mut self,
        col: usize,
        bytes: &[u8],
        quoted: bool,
    ) -> PyResult<*mut ffi::PyObject> {
        if let Some(ref casts) = self.compiled_casts {
            if let Some(c) = casts.get(col) {
                return unsafe { apply_compiled_cast(self.py, c, bytes) };
            }
            return unsafe { new_py_str(self.py, bytes) };
        }
        let py = self.py;
        unsafe {
            cast_cell_with(py, bytes, quoted, self.cast_auto, |value| {
                if CACHE && let Some(cache) = self.string_columns.get_mut(col) {
                    return cache.decode(py, value, self.source_is_ascii);
                }
                new_field_str(py, value, self.source_is_ascii)
            })
        }
    }
}

impl<const CACHE: bool> Drop for PyRowSink<'_, CACHE> {
    fn drop(&mut self) {
        if !self.cur_dict.is_null() {
            unsafe { ffi::Py_DECREF(self.cur_dict) };
            self.cur_dict = std::ptr::null_mut();
        }
    }
}

impl<'py, const CACHE: bool> RowSink for PyRowSink<'py, CACHE> {
    type Error = PyErr;

    #[inline(always)]
    fn need_header(&self) -> bool {
        self.need_header
    }

    #[inline(always)]
    fn keep_col(&self, col: usize) -> bool {
        if self.need_header {
            return true;
        }
        if let Some(ref proj) = self.projection {
            return *proj.keep_mask.get(col).unwrap_or(&false);
        }
        if self.has_header {
            return col < self.header_keys.items.len();
        }
        true
    }

    #[inline(always)]
    fn max_keep_col(&self) -> Option<usize> {
        if self.need_header {
            return None;
        }
        if let Some(ref proj) = self.projection {
            return proj.max_source_index;
        }
        if self.has_header {
            return if self.header_keys.items.is_empty() {
                None
            } else {
                Some(self.header_keys.items.len() - 1)
            };
        }
        None
    }

    #[inline(always)]
    fn begin_row(&mut self) -> PyResult<()> {
        if self.need_header {
            self.headers.clear();
            return Ok(());
        }
        if self.has_header && self.projection.is_none() {
            let d = match &self.dict_template {
                Some(template) => unsafe { ffi::PyDict_Copy(template.as_ptr()) },
                None => unsafe { ffi::PyDict_New() },
            };
            if d.is_null() {
                return Err(PyErr::fetch(self.py));
            }
            self.cur_dict = d;
        } else if let Some(ref proj) = self.projection {
            self.cur_cells.items.clear();
            // Pre-fill slots with null pointers up to headers len when needed.
            self.cur_cells
                .items
                .resize(self.headers.len(), std::ptr::null_mut());
            let _ = proj;
        } else {
            self.cur_cells.items.clear();
        }
        Ok(())
    }

    #[inline(always)]
    fn cell(&mut self, col: usize, bytes: &[u8], quoted: bool) -> PyResult<()> {
        if self.need_header {
            self.headers.push(bytes.to_vec());
            return Ok(());
        }
        let val = self.cast_cell(col, bytes, quoted)?;
        if !self.cur_dict.is_null() {
            let key = self.header_keys.items[col];
            let rc = unsafe { ffi::PyDict_SetItem(self.cur_dict, key, val) };
            unsafe { ffi::Py_DECREF(val) };
            if rc != 0 {
                return Err(PyErr::fetch(self.py));
            }
        } else if self.projection.is_some() {
            self.cur_cells.items[col] = val;
        } else {
            self.cur_cells.push(val);
        }
        Ok(())
    }

    #[inline(always)]
    fn end_row(&mut self, cols_seen: usize) -> PyResult<Control> {
        if self.need_header {
            let hdrs = std::mem::take(&mut self.headers);
            self.init_headers(hdrs)?;
            return Ok(Control::Continue);
        }

        if !self.cur_dict.is_null() {
            let ncols = self.header_keys.items.len();
            if cols_seen < ncols {
                let none = self.py.None();
                let none_ptr = none.as_ptr();
                for col in cols_seen..ncols {
                    let key = self.header_keys.items[col];
                    let rc = unsafe { ffi::PyDict_SetItem(self.cur_dict, key, none_ptr) };
                    if rc != 0 {
                        return Err(PyErr::fetch(self.py));
                    }
                }
            }
            let d = self.cur_dict;
            self.cur_dict = std::ptr::null_mut();
            let row = if let Some(ref fd) = self.frozen_dict {
                unsafe { fd.freeze_dict(self.py, d)? }
            } else {
                d
            };
            self.rows.push(row);
        } else if let Some(ref proj) = self.projection {
            let d = unsafe { ffi::PyDict_New() };
            if d.is_null() {
                return Err(PyErr::fetch(self.py));
            }
            let none = self.py.None();
            let none_ptr = none.as_ptr();
            for (out_idx, src_opt) in proj.source_indices.iter().enumerate() {
                let key = self.proj_keys.items[out_idx];
                let val_ptr = match *src_opt {
                    Some(src_idx)
                        if src_idx < cols_seen && !self.cur_cells.items[src_idx].is_null() =>
                    {
                        self.cur_cells.items[src_idx]
                    }
                    _ => none_ptr,
                };
                let rc = unsafe { ffi::PyDict_SetItem(d, key, val_ptr) };
                if rc != 0 {
                    unsafe { ffi::Py_DECREF(d) };
                    return Err(PyErr::fetch(self.py));
                }
            }
            // Clear owned cell pointers in cur_cells.
            for ptr in &mut self.cur_cells.items {
                if !ptr.is_null() {
                    unsafe { ffi::Py_DECREF(*ptr) };
                    *ptr = std::ptr::null_mut();
                }
            }
            let row = if let Some(ref fd) = self.frozen_dict {
                unsafe { fd.freeze_dict(self.py, d)? }
            } else {
                d
            };
            self.rows.push(row);
        } else if self.frozen {
            let tuple = unsafe { drain_to_py_tuple_ptr(&mut self.cur_cells, self.py)? };
            self.rows.push(tuple);
        } else {
            let len = self.cur_cells.items.len();
            let list = unsafe { ffi::PyList_New(len as ffi::Py_ssize_t) };
            if list.is_null() {
                return Err(PyErr::fetch(self.py));
            }
            for (i, ptr) in self.cur_cells.items.drain(..).enumerate() {
                unsafe { set_list_item_unchecked(list, i, ptr) };
            }
            self.rows.push(list);
        }

        if CACHE && self.emitted == 0 {
            self.string_columns
                .resize_with(cols_seen.min(128), StringColumnCache::probing);
        }
        self.emitted += 1;
        if let Some(lim) = self.limit
            && self.emitted >= lim
        {
            return Ok(Control::Stop);
        }
        Ok(Control::Continue)
    }
}

// ---------------------------------------------------------------------------
// Pure-Rust GIL-free Columnar Collector (`layout="columns"`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
enum ColVal {
    None,
    Int(i64),
    BigInt(Vec<u8>),
    Float(f64),
    Bool(bool),
    Str(Vec<u8>),
}

#[derive(Default)]
struct StringColumn {
    // A worker keeps owned bytes only for fields its encoding cannot represent.
    worker: Option<Box<worker_strings::WorkerStrings>>,
    bytes: Vec<u8>,
    // Each start is the previous nonmissing end. A missing cell stores usize::MAX;
    // a present empty string repeats the previous end.
    ends: Vec<usize>,
    known_ascii: bool,
}

impl StringColumn {
    #[inline]
    fn push(&mut self, bytes: &[u8]) {
        if let Some(worker) = &mut self.worker {
            if worker.push(bytes) {
                return;
            }
            if self.ends.is_empty() {
                self.ends.reserve(512);
                self.bytes.reserve(16 * 1024);
            }
        }
        self.bytes.extend_from_slice(bytes);
        self.ends.push(self.bytes.len());
    }

    #[inline(always)]
    fn push_owned_bytes(&mut self, bytes: &[u8]) {
        self.bytes.extend_from_slice(bytes);
        self.ends.push(self.bytes.len());
    }

    fn push_none(&mut self) {
        if let Some(worker) = &mut self.worker {
            worker.push_none();
        } else {
            self.ends.push(usize::MAX);
        }
    }

    fn values(&self) -> impl Iterator<Item = Option<&[u8]>> {
        let mut start = 0;
        self.ends.iter().map(move |&end| {
            if end == usize::MAX {
                None
            } else {
                let bytes = &self.bytes[start..end];
                start = end;
                Some(bytes)
            }
        })
    }
}

enum ColStorage {
    Unset,
    AllNone(usize),
    Int(Vec<i64>),
    Float(Vec<f64>),
    Bool(Vec<u8>),
    Str(StringColumn),
    Mixed {
        items: Vec<ColVal>,
        has_str_or_bool: bool,
        has_num: bool,
        has_bool: bool,
    },
}

impl ColStorage {
    fn new_empty() -> Self {
        Self::Unset
    }

    fn promote_to_str(&mut self) {
        let old = std::mem::replace(self, Self::Unset);
        let mut strings = StringColumn::default();
        let mut ibuf = itoa::Buffer::new();

        match old {
            ColStorage::Unset => {}
            ColStorage::AllNone(n) => {
                strings.ends.resize(n, usize::MAX);
            }
            ColStorage::Int(v) => {
                strings.ends.reserve(v.len() + 16);
                strings.bytes.reserve(v.len().saturating_mul(8));
                strings.known_ascii = true;
                for x in v {
                    strings.push_owned_bytes(ibuf.format(x).as_bytes());
                }
            }
            ColStorage::Float(v) => {
                strings.ends.reserve(v.len() + 16);
                strings.bytes.reserve(v.len().saturating_mul(12));
                strings.known_ascii = true;
                let mut fbuf = [0u8; 32];
                for x in v {
                    strings.push_owned_bytes(crate::core::float_fmt::format_f64_py(x, &mut fbuf));
                }
            }
            ColStorage::Bool(v) => {
                strings.ends.reserve(v.len() + 16);
                strings.known_ascii = true;
                for b in v {
                    let s: &[u8] = if b != 0 { b"true" } else { b"false" };
                    strings.push_owned_bytes(s);
                }
            }
            ColStorage::Str(existing) => {
                *self = ColStorage::Str(existing);
                return;
            }
            ColStorage::Mixed { items, .. } => {
                strings.ends.reserve(items.len() + 16);
                let mut fbuf = [0u8; 32];
                for item in items {
                    match item {
                        ColVal::None => strings.ends.push(usize::MAX),
                        ColVal::Int(x) => strings.push_owned_bytes(ibuf.format(x).as_bytes()),
                        ColVal::BigInt(b) => strings.push_owned_bytes(&b),
                        ColVal::Float(x) => {
                            strings.push_owned_bytes(crate::core::float_fmt::format_f64_py(
                                x, &mut fbuf,
                            ));
                        }
                        ColVal::Bool(b) => {
                            let s: &[u8] = if b { b"true" } else { b"false" };
                            strings.push_owned_bytes(s);
                        }
                        ColVal::Str(b) => strings.push_owned_bytes(&b),
                    }
                }
            }
        }
        *self = ColStorage::Str(strings);
    }

    fn promote_to_mixed(&mut self) {
        let old = std::mem::replace(self, Self::Unset);
        let (items, has_str_or_bool, has_num, has_bool) = match old {
            ColStorage::Unset => (Vec::new(), false, false, false),
            ColStorage::AllNone(n) => (vec![ColVal::None; n], false, false, false),
            ColStorage::Int(v) => (v.into_iter().map(ColVal::Int).collect(), false, true, false),
            ColStorage::Float(v) => (
                v.into_iter().map(ColVal::Float).collect(),
                false,
                true,
                false,
            ),
            ColStorage::Bool(v) => (
                v.into_iter().map(|b| ColVal::Bool(b != 0)).collect(),
                true,
                false,
                true,
            ),
            ColStorage::Str(strings) => (
                strings
                    .values()
                    .map(|value| match value {
                        Some(bytes) => ColVal::Str(bytes.to_vec()),
                        None => ColVal::None,
                    })
                    .collect(),
                true,
                false,
                false,
            ),
            ColStorage::Mixed {
                items,
                has_str_or_bool,
                has_num,
                has_bool,
            } => (items, has_str_or_bool, has_num, has_bool),
        };
        *self = ColStorage::Mixed {
            items,
            has_str_or_bool,
            has_num,
            has_bool,
        };
    }

    #[inline]
    fn push_none(&mut self) {
        match self {
            ColStorage::Unset => *self = ColStorage::AllNone(1),
            ColStorage::AllNone(n) => *n += 1,
            ColStorage::Str(strings) => strings.push_none(),
            ColStorage::Mixed { items, .. } => items.push(ColVal::None),
            ColStorage::Int(_) | ColStorage::Float(_) | ColStorage::Bool(_) => {
                self.promote_to_mixed();
                if let ColStorage::Mixed { items, .. } = self {
                    items.push(ColVal::None);
                }
            }
        }
    }

    #[inline]
    fn push_raw_str(&mut self, bytes: &[u8]) {
        match self {
            ColStorage::Unset => {
                let mut strings = StringColumn {
                    worker: None,
                    bytes: Vec::with_capacity(bytes.len().max(64)),
                    ends: Vec::with_capacity(64),
                    known_ascii: false,
                };
                strings.push(bytes);
                *self = ColStorage::Str(strings);
            }
            ColStorage::Str(strings) => {
                strings.push(bytes);
            }
            ColStorage::AllNone(_)
            | ColStorage::Int(_)
            | ColStorage::Float(_)
            | ColStorage::Bool(_)
            | ColStorage::Mixed { .. } => {
                self.promote_to_str();
                if let ColStorage::Str(strings) = self {
                    strings.push(bytes);
                }
            }
        }
    }

    #[inline]
    fn push_auto(&mut self, bytes: &[u8], quoted: bool) {
        // A string column keeps the original spelling of every subsequent field.
        if let ColStorage::Str(strings) = self {
            strings.push(bytes);
            return;
        }
        if quoted {
            self.push_raw_str(bytes);
            return;
        }
        match autocast_unquoted(bytes) {
            AutoCast::Empty => self.push_raw_str(b""),
            AutoCast::Str(b) => self.push_raw_str(b),
            AutoCast::Int(v) => match self {
                ColStorage::Unset => {
                    let mut vec = Vec::with_capacity(64);
                    vec.push(v);
                    *self = ColStorage::Int(vec);
                }
                ColStorage::Int(vec) => vec.push(v),
                ColStorage::Float(vec) => {
                    if v.unsigned_abs() <= MAX_SAFE_INTEGER {
                        vec.push(v as f64);
                    } else {
                        self.promote_to_mixed();
                        if let ColStorage::Mixed { items, has_num, .. } = self {
                            *has_num = true;
                            items.push(ColVal::Int(v));
                        }
                    }
                }
                ColStorage::AllNone(_) => {
                    self.promote_to_mixed();
                    if let ColStorage::Mixed { items, has_num, .. } = self {
                        *has_num = true;
                        items.push(ColVal::Int(v));
                    }
                }
                ColStorage::Bool(_) | ColStorage::Str(_) => {
                    self.promote_to_str();
                    self.push_raw_str(bytes);
                }
                ColStorage::Mixed {
                    items,
                    has_str_or_bool,
                    has_num,
                    ..
                } => {
                    if *has_str_or_bool {
                        self.promote_to_str();
                        self.push_raw_str(bytes);
                    } else {
                        *has_num = true;
                        items.push(ColVal::Int(v));
                    }
                }
            },
            AutoCast::BigInt(b) => match self {
                ColStorage::Unset
                | ColStorage::AllNone(_)
                | ColStorage::Int(_)
                | ColStorage::Float(_) => {
                    self.promote_to_mixed();
                    if let ColStorage::Mixed { items, has_num, .. } = self {
                        *has_num = true;
                        items.push(ColVal::BigInt(b.to_vec()));
                    }
                }
                ColStorage::Bool(_) | ColStorage::Str(_) => {
                    self.promote_to_str();
                    self.push_raw_str(b);
                }
                ColStorage::Mixed {
                    items,
                    has_str_or_bool,
                    has_num,
                    ..
                } => {
                    if *has_str_or_bool {
                        self.promote_to_str();
                        self.push_raw_str(b);
                    } else {
                        *has_num = true;
                        items.push(ColVal::BigInt(b.to_vec()));
                    }
                }
            },
            AutoCast::Float(v) => match self {
                ColStorage::Unset => {
                    let mut vec = Vec::with_capacity(64);
                    vec.push(v);
                    *self = ColStorage::Float(vec);
                }
                ColStorage::Float(vec) => vec.push(v),
                ColStorage::Int(vec) => {
                    let all_safe = vec.iter().all(|&x| x.unsigned_abs() <= MAX_SAFE_INTEGER);
                    if all_safe {
                        let mut fvec: Vec<f64> = vec.iter().map(|&x| x as f64).collect();
                        fvec.push(v);
                        *self = ColStorage::Float(fvec);
                    } else {
                        self.promote_to_mixed();
                        if let ColStorage::Mixed { items, has_num, .. } = self {
                            *has_num = true;
                            items.push(ColVal::Float(v));
                        }
                    }
                }
                ColStorage::AllNone(_) => {
                    self.promote_to_mixed();
                    if let ColStorage::Mixed { items, has_num, .. } = self {
                        *has_num = true;
                        items.push(ColVal::Float(v));
                    }
                }
                ColStorage::Bool(_) | ColStorage::Str(_) => {
                    self.promote_to_str();
                    self.push_raw_str(bytes);
                }
                ColStorage::Mixed {
                    items,
                    has_str_or_bool,
                    has_num,
                    ..
                } => {
                    if *has_str_or_bool {
                        self.promote_to_str();
                        self.push_raw_str(bytes);
                    } else {
                        *has_num = true;
                        items.push(ColVal::Float(v));
                    }
                }
            },
            AutoCast::Bool(b) => match self {
                ColStorage::Unset => {
                    let mut vec = Vec::with_capacity(64);
                    vec.push(u8::from(b));
                    *self = ColStorage::Bool(vec);
                }
                ColStorage::Bool(vec) => vec.push(u8::from(b)),
                ColStorage::AllNone(_) => {
                    self.promote_to_mixed();
                    if let ColStorage::Mixed {
                        items,
                        has_str_or_bool,
                        has_bool,
                        ..
                    } = self
                    {
                        *has_str_or_bool = true;
                        *has_bool = true;
                        items.push(ColVal::Bool(b));
                    }
                }
                ColStorage::Int(_) | ColStorage::Float(_) | ColStorage::Str(_) => {
                    self.promote_to_str();
                    self.push_raw_str(bytes);
                }
                ColStorage::Mixed {
                    items,
                    has_str_or_bool,
                    has_num,
                    has_bool,
                } => {
                    if *has_num || (*has_str_or_bool && !*has_bool) {
                        self.promote_to_str();
                        self.push_raw_str(bytes);
                    } else {
                        *has_str_or_bool = true;
                        *has_bool = true;
                        items.push(ColVal::Bool(b));
                    }
                }
            },
        }
    }

    fn into_py_object<'py>(
        self,
        py: Python<'py>,
        parts: &mut [std::vec::IntoIter<Self>],
        source: &[u8],
        packed: bool,
        frozen: bool,
        array_ctor: &mut Option<Bound<'py, PyAny>>,
    ) -> PyResult<*mut ffi::PyObject> {
        if !parts.is_empty() {
            return self.finish_parts(py, parts, source, packed, frozen, array_ctor);
        }
        match self {
            ColStorage::Unset => {
                let seq = unsafe {
                    if frozen {
                        ffi::PyTuple_New(0)
                    } else {
                        ffi::PyList_New(0)
                    }
                };
                if seq.is_null() {
                    return Err(PyErr::fetch(py));
                }
                Ok(seq)
            }
            ColStorage::AllNone(n) => {
                let seq = unsafe {
                    if frozen {
                        ffi::PyTuple_New(n as ffi::Py_ssize_t)
                    } else {
                        ffi::PyList_New(n as ffi::Py_ssize_t)
                    }
                };
                if seq.is_null() {
                    return Err(PyErr::fetch(py));
                }
                for i in 0..n {
                    unsafe { set_seq_item_unchecked(seq, i, new_py_none(py), frozen) };
                }
                Ok(seq)
            }
            ColStorage::Int(_)
            | ColStorage::Float(_)
            | ColStorage::Bool(_)
            | ColStorage::Str(_) => {
                self.finish_uniform(py, parts, source, packed, frozen, array_ctor)
            }
            ColStorage::Mixed { items, .. } => {
                let seq = unsafe {
                    if frozen {
                        ffi::PyTuple_New(items.len() as ffi::Py_ssize_t)
                    } else {
                        ffi::PyList_New(items.len() as ffi::Py_ssize_t)
                    }
                };
                if seq.is_null() {
                    return Err(PyErr::fetch(py));
                }
                for (i, item) in items.into_iter().enumerate() {
                    let res = match item {
                        ColVal::None => Ok(new_py_none(py)),
                        ColVal::Int(v) => unsafe { new_py_i64(py, v) },
                        ColVal::BigInt(b) => unsafe { new_py_bigint(py, &b) },
                        ColVal::Float(v) => unsafe { new_py_f64(py, v) },
                        ColVal::Bool(b) => Ok(unsafe { new_py_bool(b) }),
                        ColVal::Str(b) => unsafe { new_py_str(py, &b) },
                    };
                    match res {
                        Ok(o) => unsafe { set_seq_item_unchecked(seq, i, o, frozen) },
                        Err(e) => {
                            unsafe { ffi::Py_DECREF(seq) };
                            return Err(e);
                        }
                    }
                }
                Ok(seq)
            }
        }
    }
}

pub struct ColumnarSink {
    has_header: bool,
    need_header: bool,
    cast_auto: bool,
    requested_columns: Option<Vec<Vec<u8>>>,
    limit: Option<usize>,

    headers: Vec<Vec<u8>>,
    names: Vec<Vec<u8>>,
    projection: Option<ColumnProjection>,
    cols: Vec<ColStorage>,
    row_count: usize,
    row_scratch: Vec<Option<(Vec<u8>, bool)>>,
    parts: Vec<Vec<ColStorage>>,
    open_quote_at_eof: bool,
}

impl ColumnarSink {
    pub fn new(
        header_mode: HeaderMode,
        cast_auto: bool,
        requested_columns: Option<Vec<Vec<u8>>>,
        limit: Option<usize>,
    ) -> Self {
        let has_header = header_mode.has_header();
        let req_cols = if has_header { requested_columns } else { None };
        let mut s = Self {
            has_header,
            need_header: matches!(header_mode, HeaderMode::Auto),
            cast_auto,
            requested_columns: req_cols,
            limit,
            headers: Vec::new(),
            names: Vec::new(),
            projection: None,
            cols: Vec::new(),
            row_count: 0,
            row_scratch: Vec::new(),
            parts: Vec::new(),
            open_quote_at_eof: false,
        };
        if let HeaderMode::Explicit(hdrs) = header_mode {
            s.init_headers(hdrs);
        }
        s
    }

    fn init_headers(&mut self, hdrs: Vec<Vec<u8>>) {
        self.headers = hdrs;
        if let Some(ref req) = self.requested_columns {
            let proj = ColumnProjection::from_headers(&self.headers, req);
            self.names = proj.names.clone();
            self.cols = (0..self.names.len())
                .map(|_| ColStorage::new_empty())
                .collect();
            self.projection = Some(proj);
        } else {
            self.names = self.headers.clone();
            self.cols = (0..self.names.len())
                .map(|_| ColStorage::new_empty())
                .collect();
        }
        self.need_header = false;
    }

    pub(crate) fn finish(
        self,
        py: Python<'_>,
        source: &[u8],
        packed: bool,
        frozen: bool,
        frozen_dict: Option<&FrozenDictFactory>,
    ) -> PyResult<Py<PyAny>> {
        let mut array_ctor: Option<Bound<'_, PyAny>> = None;
        if !self.has_header {
            let seq = unsafe {
                if frozen {
                    ffi::PyTuple_New(self.cols.len() as ffi::Py_ssize_t)
                } else {
                    ffi::PyList_New(self.cols.len() as ffi::Py_ssize_t)
                }
            };
            if seq.is_null() {
                return Err(PyErr::fetch(py));
            }
            for (i, col) in self.cols.into_iter().enumerate() {
                let obj = match col.into_py_object(
                    py,
                    &mut [],
                    source,
                    packed,
                    frozen,
                    &mut array_ctor,
                ) {
                    Ok(o) => o,
                    Err(e) => {
                        unsafe { ffi::Py_DECREF(seq) };
                        return Err(e);
                    }
                };
                unsafe { set_seq_item_unchecked(seq, i, obj, frozen) };
            }
            return Ok(unsafe { py_from_owned_ptr(py, seq) });
        }

        let dict = unsafe { ffi::PyDict_New() };
        if dict.is_null() {
            return Err(PyErr::fetch(py));
        }
        let mut parts: Vec<_> = self.parts.into_iter().map(Vec::into_iter).collect();
        for (name, col) in self.names.into_iter().zip(self.cols) {
            let k = match unsafe { new_py_str(py, &name) } {
                Ok(k) => k,
                Err(e) => {
                    unsafe { ffi::Py_DECREF(dict) };
                    return Err(e);
                }
            };
            let v =
                match col.into_py_object(py, &mut parts, source, packed, frozen, &mut array_ctor) {
                    Ok(v) => v,
                    Err(e) => {
                        unsafe {
                            ffi::Py_DECREF(k);
                            ffi::Py_DECREF(dict);
                        }
                        return Err(e);
                    }
                };
            let rc = unsafe { ffi::PyDict_SetItem(dict, k, v) };
            unsafe {
                ffi::Py_DECREF(k);
                ffi::Py_DECREF(v);
            }
            if rc != 0 {
                unsafe { ffi::Py_DECREF(dict) };
                return Err(PyErr::fetch(py));
            }
        }
        let mapping = if let Some(fd) = frozen_dict {
            unsafe { fd.freeze_dict(py, dict)? }
        } else {
            dict
        };
        Ok(unsafe { py_from_owned_ptr(py, mapping) })
    }
}

impl RowSink for ColumnarSink {
    type Error = ();

    fn unclosed_quote(&mut self) {
        self.open_quote_at_eof = true;
    }

    #[inline(always)]
    fn need_header(&self) -> bool {
        self.need_header
    }

    #[inline(always)]
    fn keep_col(&self, col: usize) -> bool {
        if self.need_header {
            return true;
        }
        if let Some(ref proj) = self.projection {
            return *proj.keep_mask.get(col).unwrap_or(&false);
        }
        if self.has_header {
            return col < self.cols.len();
        }
        true
    }

    #[inline(always)]
    fn max_keep_col(&self) -> Option<usize> {
        if self.need_header {
            return None;
        }
        if let Some(ref proj) = self.projection {
            return proj.max_source_index;
        }
        if self.has_header {
            return if self.cols.is_empty() {
                None
            } else {
                Some(self.cols.len() - 1)
            };
        }
        None
    }

    #[inline(always)]
    fn begin_row(&mut self) -> Result<(), ()> {
        if self.need_header {
            self.headers.clear();
        } else if self.projection.is_some() {
            self.row_scratch.clear();
            self.row_scratch.resize(self.headers.len(), None);
        }
        Ok(())
    }

    #[inline(always)]
    fn cell(&mut self, col: usize, bytes: &[u8], quoted: bool) -> Result<(), ()> {
        if self.need_header {
            self.headers.push(bytes.to_vec());
            return Ok(());
        }
        if self.projection.is_some() {
            self.row_scratch[col] = Some((bytes.to_vec(), quoted));
            return Ok(());
        }
        if !self.has_header && col >= self.cols.len() {
            while self.cols.len() <= col {
                let mut storage = ColStorage::new_empty();
                if self.row_count > 0 {
                    storage = ColStorage::AllNone(self.row_count);
                }
                self.cols.push(storage);
            }
        }
        if col < self.cols.len() {
            if self.cast_auto {
                self.cols[col].push_auto(bytes, quoted);
            } else {
                self.cols[col].push_raw_str(bytes);
            }
        }
        Ok(())
    }

    #[inline(always)]
    fn end_row(&mut self, cols_seen: usize) -> Result<Control, ()> {
        if self.need_header {
            let hdrs = std::mem::take(&mut self.headers);
            self.init_headers(hdrs);
            return Ok(Control::Continue);
        }

        if let Some(ref proj) = self.projection {
            for (out_c, src_opt) in proj.source_indices.iter().enumerate() {
                match *src_opt {
                    Some(src_c) if src_c < cols_seen => {
                        if let Some((ref bytes, quoted)) = self.row_scratch[src_c] {
                            if self.cast_auto {
                                self.cols[out_c].push_auto(bytes, quoted);
                            } else {
                                self.cols[out_c].push_raw_str(bytes);
                            }
                        } else {
                            self.cols[out_c].push_none();
                        }
                    }
                    _ => self.cols[out_c].push_none(),
                }
            }
        } else if cols_seen < self.cols.len() {
            for col in cols_seen..self.cols.len() {
                self.cols[col].push_none();
            }
        }

        self.row_count += 1;
        if let Some(lim) = self.limit
            && self.row_count >= lim
        {
            return Ok(Control::Stop);
        }
        Ok(Control::Continue)
    }
}

// ---------------------------------------------------------------------------
// Public PyO3 parsing functions
// ---------------------------------------------------------------------------

fn empty_result(
    py: Python<'_>,
    header_mode: &HeaderMode,
    layout_columns: bool,
    requested_columns: Option<&[Vec<u8>]>,
    frozen: bool,
    frozen_dict: Option<&FrozenDictFactory>,
) -> PyResult<Py<PyAny>> {
    if layout_columns && header_mode.has_header() {
        let dict = unsafe { ffi::PyDict_New() };
        if dict.is_null() {
            return Err(PyErr::fetch(py));
        }
        if let HeaderMode::Explicit(hdrs) = header_mode {
            let names: Vec<Vec<u8>> = if let Some(req) = requested_columns {
                req.to_vec()
            } else {
                hdrs.clone()
            };
            for name in names {
                let k = match unsafe { new_py_str(py, &name) } {
                    Ok(k) => k,
                    Err(e) => {
                        unsafe { ffi::Py_DECREF(dict) };
                        return Err(e);
                    }
                };
                let v = unsafe {
                    if frozen {
                        ffi::PyTuple_New(0)
                    } else {
                        ffi::PyList_New(0)
                    }
                };
                if v.is_null() {
                    unsafe {
                        ffi::Py_DECREF(k);
                        ffi::Py_DECREF(dict);
                    }
                    return Err(PyErr::fetch(py));
                }
                let rc = unsafe { ffi::PyDict_SetItem(dict, k, v) };
                unsafe {
                    ffi::Py_DECREF(k);
                    ffi::Py_DECREF(v);
                }
                if rc != 0 {
                    unsafe { ffi::Py_DECREF(dict) };
                    return Err(PyErr::fetch(py));
                }
            }
        }
        let mapping = if let Some(fd) = frozen_dict {
            unsafe { fd.freeze_dict(py, dict)? }
        } else {
            dict
        };
        return Ok(unsafe { py_from_owned_ptr(py, mapping) });
    }
    if layout_columns && frozen {
        return Ok(pyo3::types::PyTuple::empty(py).into_any().unbind());
    }
    Ok(pyo3::types::PyList::empty(py).into_any().unbind())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn parse_raw_slice(
    py: Python<'_>,
    raw: &[u8],
    immutable_for_detach: bool,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header_mode: HeaderMode,
    cast_auto: bool,
    compiled_casts: Option<Vec<CompiledCast>>,
    requested_columns: Option<Vec<Vec<u8>>>,
    layout_columns: bool,
    skip: usize,
    limit: Option<usize>,
    frozen: bool,
    packed: bool,
) -> PyResult<Py<PyAny>> {
    let frozen_dict = FrozenDictFactory::resolve(py, frozen)?;

    if let Some(0) = limit {
        return empty_result(
            py,
            &header_mode,
            layout_columns,
            requested_columns.as_deref(),
            frozen,
            frozen_dict.as_ref(),
        );
    }

    let delim_bytes = delimiter.filter(|s| !s.is_empty()).map(|s| s.as_bytes());
    let nl_bytes = newline.filter(|s| !s.is_empty()).map(|s| s.as_bytes());

    let mut data = strip_bom(raw);
    if skip > 0 {
        let res = skip_rows(data, skip, false, false, nl_bytes);
        data = &data[res.offset..];
    }
    if is_blank_ws(data) {
        return empty_result(
            py,
            &header_mode,
            layout_columns,
            requested_columns.as_deref(),
            frozen,
            frozen_dict.as_ref(),
        );
    }

    if layout_columns && compiled_casts.is_none() {
        let mut col_sink = ColumnarSink::new(header_mode, cast_auto, requested_columns, limit);
        if immutable_for_detach {
            let nl = match nl_bytes {
                Some(n) => n,
                None => detect_newline(data).as_bytes(),
            };
            let delim = match delim_bytes {
                Some(d) => d,
                None => detect_delimiter(data).as_bytes(),
            };
            let cfg = crate::core::scanner::ScanConfig::new(delim, nl);
            py.detach(|| col_sink.scan_immutable(data, cfg));
            return col_sink.finish(py, data, packed, frozen, frozen_dict.as_ref());
        }
        let _ = parse_whole_bytes(data, 0, delim_bytes, nl_bytes, &mut col_sink);
        return col_sink.finish(py, &[], packed, frozen, frozen_dict.as_ref());
    }

    if layout_columns {
        let has_hdr = header_mode.has_header();
        let req_cols_clone = requested_columns.clone();
        let mut row_sink = PyRowSink::<false>::new(
            py,
            header_mode,
            cast_auto,
            compiled_casts,
            requested_columns,
            limit,
            (data.len() / 64).clamp(16, 262_144),
            false,
            None,
        )?;
        let nl = match nl_bytes {
            Some(n) => n,
            None => detect_newline(data).as_bytes(),
        };
        let delim = match delim_bytes {
            Some(d) => d,
            None => detect_delimiter(data).as_bytes(),
        };
        crate::core::scanner::scan_csv(
            data,
            crate::core::scanner::ScanConfig::new(delim, nl),
            &mut row_sink,
        )?;
        let hdrs: Vec<Vec<u8>> = if let Some(req) = req_cols_clone {
            req
        } else {
            row_sink.headers_snapshot()
        };
        let rows_obj = row_sink.take_all()?;
        let rows_list = rows_obj.bind(py).cast::<pyo3::types::PyList>()?;
        if !has_hdr {
            let max_cols = rows_list
                .iter()
                .map(|r| r.len().unwrap_or(0))
                .max()
                .unwrap_or(0);
            let out = unsafe {
                let ptr = if frozen {
                    ffi::PyTuple_New(max_cols as ffi::Py_ssize_t)
                } else {
                    ffi::PyList_New(max_cols as ffi::Py_ssize_t)
                };
                Bound::<PyAny>::from_owned_ptr_or_err(py, ptr)?
            };
            for c in 0..max_cols {
                let col_list = pyo3::types::PyList::empty(py);
                for r in rows_list.iter() {
                    let row_seq = r.cast::<pyo3::types::PyList>()?;
                    if c < row_seq.len() {
                        col_list.append(row_seq.get_item(c)?)?;
                    } else {
                        col_list.append(py.None())?;
                    }
                }
                let col_ptr = if frozen {
                    let t = unsafe { ffi::PyList_AsTuple(col_list.as_ptr()) };
                    if t.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    t
                } else {
                    col_list.into_ptr()
                };
                unsafe { set_seq_item_unchecked(out.as_ptr(), c, col_ptr, frozen) };
            }
            return Ok(out.unbind());
        }
        let dict = pyo3::types::PyDict::new(py);
        for name_bytes in hdrs {
            let k = unsafe { py_from_owned_ptr(py, new_py_str(py, &name_bytes)?) };
            let col_list = pyo3::types::PyList::empty(py);
            for r in rows_list.iter() {
                let d = r.cast::<pyo3::types::PyDict>()?;
                match d.get_item(k.bind(py))? {
                    Some(v) => col_list.append(v)?,
                    None => col_list.append(py.None())?,
                }
            }
            if frozen {
                let col_tuple = unsafe {
                    Bound::<PyAny>::from_owned_ptr_or_err(
                        py,
                        ffi::PyList_AsTuple(col_list.as_ptr()),
                    )?
                };
                dict.set_item(k.bind(py), col_tuple)?;
            } else {
                dict.set_item(k.bind(py), col_list)?;
            }
        }
        let dict_ptr = dict.into_ptr();
        let mapping = if let Some(ref fd) = frozen_dict {
            unsafe { fd.freeze_dict(py, dict_ptr)? }
        } else {
            dict_ptr
        };
        return Ok(unsafe { py_from_owned_ptr(py, mapping) });
    }

    let nl = nl_bytes.unwrap_or_else(|| detect_newline(data).as_bytes());
    let delim = delim_bytes.unwrap_or_else(|| detect_delimiter(data).as_bytes());
    let cfg = crate::core::scanner::ScanConfig::new(delim, nl);
    if immutable_for_detach
        && data.len() >= 2 * 1024 * 1024
        && compiled_casts.is_none()
        && requested_columns.is_none()
        && limit.is_none()
        && cfg.standard_newline
        && delim.len() == 1
        && !matches!(delim[0], b'"' | b'\n' | b'\r')
        && !cfg!(target_arch = "wasm32")
        && std::thread::available_parallelism().is_ok_and(|n| n.get() > 1)
    {
        return row_blocks::parse(py, data, cfg, header_mode, cast_auto, frozen, frozen_dict);
    }
    let cached = data.len() >= 65_536
        && limit.is_none_or(|n| n >= 128)
        && compiled_casts.is_none()
        && requested_columns.is_none()
        && delim.len() == 1
        && cfg.standard_newline
        && sample_has_repeated_fields(data, delim[0]);
    let source_is_ascii = immutable_for_detach
        && limit.is_none()
        && compiled_casts.is_none()
        && data.len() >= 4096
        && data.is_ascii();
    if !cached && matches!(header_mode, HeaderMode::None) && !cast_auto && compiled_casts.is_none()
    {
        let mut sink = RawRows {
            py,
            source_is_ascii,
            frozen,
            row: OwnedPyVec::with_capacity(16),
            rows: OwnedPyVec::with_capacity((data.len() / 64).clamp(16, 262_144)),
            limit,
        };
        crate::core::scanner::scan_csv(data, cfg, &mut sink)?;
        return unsafe { sink.rows.drain_to_py_list(py) };
    }
    let parse_rows = if cached {
        parse_rows::<true>
    } else {
        parse_rows::<false>
    };
    parse_rows(
        py,
        data,
        source_is_ascii,
        cfg,
        header_mode,
        cast_auto,
        compiled_casts,
        requested_columns,
        limit,
        frozen,
        frozen_dict,
    )
}

#[allow(clippy::too_many_arguments)]
fn parse_rows<const CACHE: bool>(
    py: Python<'_>,
    data: &[u8],
    source_is_ascii: bool,
    cfg: crate::core::scanner::ScanConfig<'_>,
    header_mode: HeaderMode,
    cast_auto: bool,
    compiled_casts: Option<Vec<CompiledCast>>,
    requested_columns: Option<Vec<Vec<u8>>>,
    limit: Option<usize>,
    frozen: bool,
    frozen_dict: Option<FrozenDictFactory>,
) -> PyResult<Py<PyAny>> {
    let mut row_sink = PyRowSink::<CACHE>::new(
        py,
        header_mode,
        cast_auto,
        compiled_casts,
        requested_columns,
        limit,
        (data.len() / 64).clamp(16, 262_144),
        frozen,
        frozen_dict,
    )?;
    row_sink.source_is_ascii = source_is_ascii;
    crate::core::scanner::scan_csv(data, cfg, &mut row_sink)?;
    row_sink.take_all()
}

#[pyfunction]
#[pyo3(signature = (source, delimiter=None, newline=None, header=None, cast=None, columns=None, layout="rows", skip=0, limit=None, frozen=false, packed=None))]
#[allow(clippy::too_many_arguments)]
pub fn parse_bytes(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    layout: &str,
    skip: isize,
    limit: Option<isize>,
    frozen: bool,
    packed: Option<bool>,
) -> PyResult<Py<PyAny>> {
    let layout_columns = match layout {
        "rows" => false,
        "columns" => true,
        _ => {
            return Err(pyo3::exceptions::PyValueError::new_err(format!(
                "Invalid layout: {layout:?}. Expected 'rows' or 'columns'."
            )));
        }
    };
    let header_mode = parse_header_mode(header)?;
    let (cast_auto, compiled_casts) = match cast {
        None => (true, None),
        Some(c) => compile_parse_casts(py, c)?,
    };
    let req_cols = parse_columns_opt(columns)?;
    let skip_n = usize::try_from(skip.max(0)).unwrap_or(0);
    let limit_n = limit.map(|l| usize::try_from(l.max(0)).unwrap_or(0));
    let packed = packed.unwrap_or(true);

    let mut buf = extract_buffer_bytes(source)?;
    if let Some(casts) = &compiled_casts
        && !buf.is_immutable()
        && limit_n != Some(0)
        && casts
            .iter()
            .any(|c| !matches!(c, CompiledCast::Str | CompiledCast::Bool))
    {
        // Numeric cast names can call a Python builtin, and custom casts call user code.
        // Even a read-only view may expose storage writable through its exporter.
        buf = VecOrBorrowed::Owned(buf.as_slice().to_vec());
    }
    let immutable = buf.is_immutable();
    parse_raw_slice(
        py,
        buf.as_slice(),
        immutable,
        delimiter,
        newline,
        header_mode,
        cast_auto,
        compiled_casts,
        req_cols,
        layout_columns,
        skip_n,
        limit_n,
        frozen,
        packed,
    )
}

#[pyfunction]
#[pyo3(signature = (source, delimiter=None, newline=None, header=None, cast=None, columns=None, layout="rows", skip=0, limit=None, frozen=false, packed=None))]
#[allow(clippy::too_many_arguments)]
pub fn parse_str(
    py: Python<'_>,
    source: &Bound<'_, pyo3::types::PyString>,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    layout: &str,
    skip: isize,
    limit: Option<isize>,
    frozen: bool,
    packed: Option<bool>,
) -> PyResult<Py<PyAny>> {
    let layout_columns = match layout {
        "rows" => false,
        "columns" => true,
        _ => {
            return Err(pyo3::exceptions::PyValueError::new_err(format!(
                "Invalid layout: {layout:?}. Expected 'rows' or 'columns'."
            )));
        }
    };
    let header_mode = parse_header_mode(header)?;
    let (cast_auto, compiled_casts) = match cast {
        None => (true, None),
        Some(c) => compile_parse_casts(py, c)?,
    };
    let req_cols = parse_columns_opt(columns)?;
    let skip_n = usize::try_from(skip.max(0)).unwrap_or(0);
    let limit_n = limit.map(|l| usize::try_from(l.max(0)).unwrap_or(0));
    let packed = packed.unwrap_or(true);

    let raw_cow = py_str_as_bytes(source)?;
    // `str` in Python is immutable; its cached UTF-8 pointer stays valid for the whole call.
    parse_raw_slice(
        py,
        raw_cow.as_ref(),
        true,
        delimiter,
        newline,
        header_mode,
        cast_auto,
        compiled_casts,
        req_cols,
        layout_columns,
        skip_n,
        limit_n,
        frozen,
        packed,
    )
}

#[cfg(all(unix, target_pointer_width = "64"))]
struct MappedFile {
    ptr: *mut std::ffi::c_void,
    len: usize,
}

#[cfg(all(unix, target_pointer_width = "64"))]
impl MappedFile {
    fn open(file: &std::fs::File, len: usize) -> Option<Self> {
        use std::os::unix::io::AsRawFd;
        const PROT_READ: std::ffi::c_int = 1;
        const MAP_PRIVATE: std::ffi::c_int = 2;
        const MAP_FAILED: *mut std::ffi::c_void = !0usize as *mut std::ffi::c_void;
        unsafe extern "C" {
            fn mmap(
                addr: *mut std::ffi::c_void,
                len: usize,
                prot: std::ffi::c_int,
                flags: std::ffi::c_int,
                fd: std::ffi::c_int,
                offset: i64,
            ) -> *mut std::ffi::c_void;
        }
        let ptr = unsafe {
            mmap(
                std::ptr::null_mut(),
                len,
                PROT_READ,
                MAP_PRIVATE,
                file.as_raw_fd(),
                0,
            )
        };
        if ptr == MAP_FAILED || ptr.is_null() {
            return None;
        }
        Some(Self { ptr, len })
    }

    fn as_slice(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr.cast::<u8>(), self.len) }
    }
}

#[cfg(all(unix, target_pointer_width = "64"))]
impl Drop for MappedFile {
    fn drop(&mut self) {
        unsafe extern "C" {
            fn munmap(addr: *mut std::ffi::c_void, len: usize) -> std::ffi::c_int;
        }
        unsafe {
            munmap(self.ptr, self.len);
        }
    }
}

#[pyfunction]
#[pyo3(signature = (path, delimiter=None, newline=None, header=None, cast=None, columns=None, layout="rows", skip=0, limit=None, frozen=false, packed=None))]
#[allow(clippy::too_many_arguments)]
pub fn parse_path(
    py: Python<'_>,
    path: PathBuf,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    layout: &str,
    skip: isize,
    limit: Option<isize>,
    frozen: bool,
    packed: Option<bool>,
) -> PyResult<Py<PyAny>> {
    let layout_columns = match layout {
        "rows" => false,
        "columns" => true,
        _ => {
            return Err(pyo3::exceptions::PyValueError::new_err(format!(
                "Invalid layout: {layout:?}. Expected 'rows' or 'columns'."
            )));
        }
    };
    let header_mode = parse_header_mode(header)?;
    let (cast_auto, compiled_casts) = match cast {
        None => (true, None),
        Some(c) => compile_parse_casts(py, c)?,
    };
    let req_cols = parse_columns_opt(columns)?;
    let skip_n = usize::try_from(skip.max(0)).unwrap_or(0);
    let limit_n = limit.map(|l| usize::try_from(l.max(0)).unwrap_or(0));
    let packed = packed.unwrap_or(true);

    let delim_std = match delimiter.filter(|s| !s.is_empty()) {
        None => true,
        Some(d) => {
            let b = d.as_bytes();
            b.len() == 1 && !matches!(b[0], b'"' | b'\r' | b'\n')
        }
    };
    let nl_std = match newline.filter(|s| !s.is_empty()) {
        None => true,
        Some(n) => matches!(n.as_bytes(), b"\n" | b"\r\n" | b"\r"),
    };
    if !layout_columns
        && compiled_casts.is_none()
        && req_cols.is_none()
        && limit_n.is_none()
        && delim_std
        && nl_std
        && !cfg!(target_arch = "wasm32")
        && std::thread::available_parallelism().is_ok_and(|n| n.get() > 1)
    {
        let file = py
            .detach(|| std::fs::File::open(&path))
            .map_err(PyErr::from)?;
        let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);
        // Stream very large files (> 64 MB) to bound peak RAM; for 2–64 MB files,
        // reading once and running `row_blocks::parse_parallel` on the persistent
        // worker pool avoids per-call OS thread spawns and channel overhead.
        if file_len > 64 * 1024 * 1024 {
            return stream_blocks::parse_file_to_list(
                py,
                file,
                file_len as usize,
                delimiter,
                newline,
                header_mode,
                cast_auto,
                skip_n,
                frozen,
            );
        }
    }

    #[cfg(all(unix, target_pointer_width = "64"))]
    if let Ok(file) = py.detach(|| std::fs::File::open(&path))
        && let Ok(meta) = file.metadata()
        && meta.is_file()
        && meta.len() >= 128 * 1024
        && let Some(mapped) = MappedFile::open(&file, meta.len() as usize)
    {
        return parse_raw_slice(
            py,
            mapped.as_slice(),
            true,
            delimiter,
            newline,
            header_mode,
            cast_auto,
            compiled_casts,
            req_cols,
            layout_columns,
            skip_n,
            limit_n,
            frozen,
            packed,
        );
    }

    let bytes = py.detach(|| std::fs::read(&path)).map_err(PyErr::from)?;

    parse_raw_slice(
        py,
        &bytes,
        true,
        delimiter,
        newline,
        header_mode,
        cast_auto,
        compiled_casts,
        req_cols,
        layout_columns,
        skip_n,
        limit_n,
        frozen,
        packed,
    )
}

#[pyfunction]
pub fn detect_delimiter_py(source: &Bound<'_, PyAny>) -> PyResult<&'static str> {
    if let Ok(s) = source.cast::<pyo3::types::PyString>() {
        let cow = py_str_as_bytes(s)?;
        return Ok(detect_delimiter(cow.as_ref()));
    }
    let buf = extract_buffer_bytes(source)?;
    Ok(detect_delimiter(buf.as_slice()))
}

#[pyfunction]
pub fn detect_newline_py(source: &Bound<'_, PyAny>) -> PyResult<&'static str> {
    if let Ok(s) = source.cast::<pyo3::types::PyString>() {
        let cow = py_str_as_bytes(s)?;
        return Ok(detect_newline(cow.as_ref()));
    }
    let buf = extract_buffer_bytes(source)?;
    Ok(detect_newline(buf.as_slice()))
}

#[cfg(test)]
mod tests {
    use super::{BlockFlags, is_range_ascii, prescan_block_16b};

    #[test]
    fn test_non_ascii_blocks_bitset() {
        // Pure-ASCII input must leave bitmap empty and detect quote/CR flags.
        let mut ascii_buf = vec![b'a'; 16 * 130 + 17];
        let mut bits = vec![123u64];
        assert_eq!(
            prescan_block_16b(&ascii_buf, &mut bits),
            BlockFlags {
                has_quote: false,
                has_cr: false,
                is_ascii: true,
            }
        );
        assert!(bits.is_empty());

        ascii_buf[70] = b'"';
        ascii_buf[16 * 130 + 5] = b'\r';
        assert_eq!(
            prescan_block_16b(&ascii_buf, &mut bits),
            BlockFlags {
                has_quote: true,
                has_cr: true,
                is_ascii: true,
            }
        );
        assert!(bits.is_empty());

        // 16B granularity: mark chunk 0, chunk 2 (within same 64B block as chunk 0),
        // chunk 63, chunk 64, and tail chunk 131 as non-ASCII.
        let mut buf = vec![b'a'; 16 * 130 + 17];
        buf[5] = 0xC3;
        buf[2 * 16 + 3] = 0xD0;
        buf[63 * 16 + 10] = 0xE2;
        buf[64 * 16] = 0x80;
        buf[130 * 16 + 16] = 0xFF;
        buf[16 + 2] = b'"';

        let flags = prescan_block_16b(&buf, &mut bits);
        assert_eq!(
            flags,
            BlockFlags {
                has_quote: true,
                has_cr: false,
                is_ascii: false,
            }
        );
        // 16 * 130 + 17 = 2097 bytes => 132 16B chunks => 3 u64 words.
        assert_eq!(bits.len(), 3);

        // Single-chunk checks (16B precision inside a 64B stride)
        assert!(!is_range_ascii(&bits, 0, 10));
        assert!(is_range_ascii(&bits, 16, 32));
        assert!(!is_range_ascii(&bits, 32, 48));
        assert!(is_range_ascii(&bits, 48, 64));
        assert!(is_range_ascii(&bits, 62 * 16, 63 * 16));
        assert!(!is_range_ascii(&bits, 63 * 16, 63 * 16 + 1));
        assert!(!is_range_ascii(&bits, 64 * 16, 64 * 16 + 1));
        assert!(is_range_ascii(&bits, 65 * 16, 131 * 16));
        assert!(!is_range_ascii(&bits, 131 * 16, 131 * 16 + 1));

        // Cross-chunk and cross-word checks
        assert!(is_range_ascii(&bits, 48, 63 * 16));
        assert!(!is_range_ascii(&bits, 48, 63 * 16 + 1));
        assert!(!is_range_ascii(&bits, 62 * 16, 65 * 16));
        assert!(is_range_ascii(&bits, 65 * 16 + 5, 131 * 16));
        assert!(!is_range_ascii(&bits, 65 * 16 + 5, 131 * 16 + 1));
        assert!(is_range_ascii(&bits, 100, 100));
    }
}
