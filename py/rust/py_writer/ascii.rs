use super::MinimalWriter;
use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::sync::critical_section::with_critical_section;
use pyo3::types::{PyList, PyTuple};
use std::mem::MaybeUninit;

// An exact, ready Unicode object owns this slice for its lifetime. Classic
// little-endian CPython 3.10–3.14 lays out the compact and ASCII bits at 5
// and 6 in the first state byte. Other builds ask CPython for the data address.
#[inline]
pub(super) unsafe fn compact_ascii_bytes<'a>(
    item: *mut ffi::PyObject,
    ascii_flags: bool,
) -> Option<&'a [u8]> {
    unsafe {
        let ascii = item.cast::<ffi::PyASCIIObject>();
        let data = ascii.add(1).cast::<u8>();
        let compact = if ascii_flags {
            std::ptr::addr_of!((*ascii).state).cast::<u8>().read() & 0x60 == 0x60
        } else {
            ffi::PyUnicode_DATA(item) == data.cast()
        };
        compact.then(|| std::slice::from_raw_parts(data, ffi::PyUnicode_GET_LENGTH(item) as usize))
    }
}

pub(super) fn text_record<'py>(
    py: Python<'py>,
    row: &Bound<'py, PyAny>,
    writer: &MinimalWriter,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    if !row.is_exact_instance_of::<PyList>() && !row.is_exact_instance_of::<PyTuple>() {
        return Ok(None);
    }
    with_critical_section(row, || unsafe {
        let n = ffi::PySequence_Fast_GET_SIZE(row.as_ptr()) as usize;
        if n < 5 {
            return Ok(None);
        }
        let items = std::slice::from_raw_parts(ffi::PySequence_Fast_ITEMS(row.as_ptr()), n);
        let mut record = Record::new();
        for &item in items {
            if ffi::PyUnicode_CheckExact(item) == 0 {
                return Ok(None);
            }
            if ffi::PyUnicode_READY(item) != 0 {
                return Err(PyErr::fetch(py));
            }
            let Some(field) = compact_ascii_bytes(item, writer.ascii_flags) else {
                return Ok(None);
            };
            if !record.push(field, writer.delimiter) {
                return Ok(None);
            }
        }
        record.finish(py, writer.legacy_nul)
    })
}

/// Append a record into the spare capacity of a caller-owned ASCII chunk.
pub(super) fn append_batch_row(
    py: Python<'_>,
    row: &Bound<'_, PyAny>,
    writer: &MinimalWriter,
    chunk: &mut Vec<u8>,
) -> PyResult<bool> {
    if !row.is_exact_instance_of::<PyList>() && !row.is_exact_instance_of::<PyTuple>() {
        return Ok(false);
    }
    with_critical_section(row, || unsafe {
        let n = ffi::PySequence_Fast_GET_SIZE(row.as_ptr()) as usize;
        if n < 5 {
            return Ok(false);
        }
        let items = std::slice::from_raw_parts(ffi::PySequence_Fast_ITEMS(row.as_ptr()), n);
        append_batch_fields(py, items, writer, chunk)
    })
}

// The caller holds the owning container while each field pointer is borrowed.
pub(super) unsafe fn append_batch_fields(
    py: Python<'_>,
    items: &[*mut ffi::PyObject],
    writer: &MinimalWriter,
    chunk: &mut Vec<u8>,
) -> PyResult<bool> {
    unsafe {
        let mut offset = chunk.len();
        for &item in items {
            if ffi::PyUnicode_CheckExact(item) == 0 {
                return Ok(false);
            }
            if ffi::PyUnicode_READY(item) != 0 {
                return Err(PyErr::fetch(py));
            }
            let Some(field) = compact_ascii_bytes(item, writer.ascii_flags) else {
                return Ok(false);
            };
            let space = chunk.capacity() - offset;
            if space < 4 || field.len() > (space - 4) / 2 {
                return Ok(false);
            }
            let dst = chunk.as_mut_ptr().add(offset);
            let size = if copy_plain(dst, field, writer.delimiter) {
                field.len()
            } else {
                // Each eligible write sees just CRLF in StringIO's newline
                // decoder, even if a later allocation or cursor check fails.
                if memchr::memchr2(b'\r', b'\n', field).is_some() {
                    return Ok(false);
                }
                copy_quoted(dst, field)
            };
            dst.add(size).write(writer.delimiter);
            offset += size + 1;
        }
        chunk.as_mut_ptr().add(offset - 1).write(b'\r');
        chunk.as_mut_ptr().add(offset).write(b'\n');
        chunk.set_len(offset + 1);
        Ok(true)
    }
}
const CAPACITY: usize = 2048;

// A short multi-field ASCII record fits here, including doubled quotes and
// CRLF. Larger records continue through the reusable growable buffer.
pub(super) struct Record {
    scratch: MaybeUninit<[u8; CAPACITY]>,
    used: usize,
}

impl Record {
    pub(super) fn new() -> Self {
        Self {
            scratch: MaybeUninit::uninit(),
            used: 0,
        }
    }

    // The caller must supply an ASCII field and delimiter. This allows finish
    // to allocate a compact ASCII string without scanning the encoded bytes.
    #[inline]
    pub(super) unsafe fn push(&mut self, field: &[u8], delimiter: u8) -> bool {
        // The worst case doubles every byte and adds two quotes, one field
        // separator and a spare byte for the final newline.
        if self.used > CAPACITY - 4 || field.len() > (CAPACITY - 4 - self.used) / 2 {
            return false;
        }
        unsafe {
            let dst = self.scratch.as_mut_ptr().cast::<u8>().add(self.used);
            let size = if copy_plain(dst, field, delimiter) {
                field.len()
            } else {
                copy_quoted(dst, field)
            };
            dst.add(size).write(delimiter);
            self.used += size + 1;
        }
        true
    }

    pub(super) fn finish<'py>(
        &mut self,
        py: Python<'py>,
        legacy_nul: bool,
    ) -> PyResult<Option<Bound<'py, PyAny>>> {
        if self.used == 0 {
            return Ok(None);
        }
        unsafe {
            let ptr = self.scratch.as_mut_ptr().cast::<u8>();
            ptr.add(self.used - 1).write(b'\r');
            ptr.add(self.used).write(b'\n');
            let bytes = std::slice::from_raw_parts(ptr, self.used + 1);
            if legacy_nul && memchr::memchr(0, bytes).is_some() {
                return Ok(None);
            }
            let text = crate::py_util::new_compact_ascii_str(py, bytes)?;
            Ok(Some(Bound::from_owned_ptr(py, text)))
        }
    }
}

pub(super) fn append_field(record: &mut Vec<u8>, field: &[u8], delimiter: u8, single: bool) {
    if !(single && field.is_empty()) {
        record.reserve(field.len());
        let start = record.len();
        unsafe {
            if copy_plain(record.as_mut_ptr().add(start), field, delimiter) {
                record.set_len(start + field.len());
                return;
            }
        }
    }
    write_quoted_bytes(record, field);
}

// The caller provides space for two quotes and two bytes per source byte.
#[inline]
unsafe fn copy_quoted(dst: *mut u8, field: &[u8]) -> usize {
    unsafe {
        dst.write(b'"');
        let mut pos = 0;
        let mut used = 1;
        for at in memchr::memchr_iter(b'"', field) {
            let count = at + 1 - pos;
            std::ptr::copy_nonoverlapping(field.as_ptr().add(pos), dst.add(used), count);
            used += count;
            dst.add(used).write(b'"');
            used += 1;
            pos = at + 1;
        }
        let count = field.len() - pos;
        std::ptr::copy_nonoverlapping(field.as_ptr().add(pos), dst.add(used), count);
        used += count;
        dst.add(used).write(b'"');
        used + 1
    }
}

// The caller provides at least field.len() writable bytes. Copying short
// fields with overlapping end loads keeps both loads inside the source.
#[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
#[inline(always)]
unsafe fn copy_plain(dst: *mut u8, field: &[u8], delim: u8) -> bool {
    use std::arch::aarch64::{
        vceqq_u8, vcombine_u8, vcreate_u8, vdupq_n_u8, vld1_u8, vld1q_u8, vmaxvq_u8, vorrq_u8,
        vst1_u8, vst1q_u8,
    };
    unsafe {
        let test = |v| {
            vorrq_u8(
                vorrq_u8(
                    vceqq_u8(v, vdupq_n_u8(delim)),
                    vceqq_u8(v, vdupq_n_u8(b'"')),
                ),
                vorrq_u8(
                    vceqq_u8(v, vdupq_n_u8(b'\r')),
                    vceqq_u8(v, vdupq_n_u8(b'\n')),
                ),
            )
        };
        let len = field.len();
        if len < 4 {
            let special = |b| b == delim || matches!(b, b'"' | b'\r' | b'\n');
            match *field {
                [] => return true,
                [a] if !special(a) => {
                    dst.write(a);
                    return true;
                }
                [a, b] if !special(a) && !special(b) => {
                    dst.cast::<[u8; 2]>().write([a, b]);
                    return true;
                }
                [a, b, c] if !special(a) && !special(b) && !special(c) => {
                    dst.cast::<[u8; 3]>().write([a, b, c]);
                    return true;
                }
                _ => (),
            }
        } else if len > 32 {
            let mut pos = 0;
            let mut mask = vdupq_n_u8(0);
            while pos + 16 < len {
                mask = vorrq_u8(mask, test(vld1q_u8(field.as_ptr().add(pos))));
                pos += 16;
            }
            mask = vorrq_u8(mask, test(vld1q_u8(field.as_ptr().add(len - 16))));
            if vmaxvq_u8(mask) == 0 {
                std::ptr::copy_nonoverlapping(field.as_ptr(), dst, len);
                return true;
            }
        } else if len >= 16 {
            let a = vld1q_u8(field.as_ptr());
            let b = vld1q_u8(field.as_ptr().add(len - 16));
            if vmaxvq_u8(vorrq_u8(test(a), test(b))) == 0 {
                vst1q_u8(dst, a);
                vst1q_u8(dst.add(len - 16), b);
                return true;
            }
        } else if len >= 8 {
            let a = vld1_u8(field.as_ptr());
            let b = vld1_u8(field.as_ptr().add(len - 8));
            if vmaxvq_u8(test(vcombine_u8(a, b))) == 0 {
                vst1_u8(dst, a);
                vst1_u8(dst.add(len - 8), b);
                return true;
            }
        } else {
            let a = field.as_ptr().cast::<u32>().read_unaligned();
            let b = field.as_ptr().add(len - 4).cast::<u32>().read_unaligned();
            let both = vcreate_u8((a as u64) | ((b as u64) << 32));
            if vmaxvq_u8(test(vcombine_u8(both, both))) == 0 {
                dst.cast::<u32>().write_unaligned(a);
                dst.add(len - 4).cast::<u32>().write_unaligned(b);
                return true;
            }
        }
    }
    false
}

#[cfg(not(all(target_arch = "aarch64", target_feature = "neon")))]
#[inline]
unsafe fn copy_plain(dst: *mut u8, field: &[u8], delimiter: u8) -> bool {
    if field
        .iter()
        .any(|&b| b == delimiter || matches!(b, b'"' | b'\r' | b'\n'))
    {
        return false;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(field.as_ptr(), dst, field.len());
    }
    true
}

/// Write a CSV string field enclosed in double quotes, doubling any internal `"` using `memchr` SIMD.
#[inline]
pub(crate) fn write_quoted_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    if bytes.len() < 16 {
        let copied = match bytes.len() {
            4..=7 => write_quote_free_words::<4>(out, bytes),
            8..=15 => write_quote_free_words::<8>(out, bytes),
            _ => false,
        };
        if copied {
            return;
        }
        out.reserve(2 + 2 * bytes.len());
        let start = out.len();
        unsafe {
            let dst = out.as_mut_ptr().add(start);
            dst.write(b'"');
            let mut used = 1;
            for &byte in bytes {
                dst.add(used).write(byte);
                used += 1;
                if byte == b'"' {
                    dst.add(used).write(byte);
                    used += 1;
                }
            }
            dst.add(used).write(b'"');
            out.set_len(start + used + 1);
        }
        return;
    }
    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    if bytes.len() <= 32 && write_short_unescaped(out, bytes) {
        return;
    }
    out.push(b'"');
    let mut start = 0usize;
    while let Some(rel) = memchr::memchr(b'"', &bytes[start..]) {
        let q = start + rel;
        out.extend_from_slice(&bytes[start..q + 1]);
        out.push(b'"');
        start = q + 1;
    }
    out.extend_from_slice(&bytes[start..]);
    out.push(b'"');
}

#[inline]
fn write_quote_free_words<const N: usize>(out: &mut Vec<u8>, bytes: &[u8]) -> bool {
    let last = bytes.len() - N;
    let mut first_word = [0u8; 8];
    let mut last_word = [0u8; 8];
    first_word[..N].copy_from_slice(&bytes[..N]);
    last_word[..N].copy_from_slice(&bytes[last..]);
    let has_quote = |word| {
        let x = u64::from_ne_bytes(word) ^ u64::from_ne_bytes([b'"'; 8]);
        x.wrapping_sub(0x0101010101010101) & !x & 0x8080808080808080 != 0
    };
    if has_quote(first_word) || has_quote(last_word) {
        return false;
    }

    let start = out.len();
    out.reserve(bytes.len() + 2);
    unsafe {
        let dst = out.as_mut_ptr().add(start);
        dst.write(b'"');
        std::ptr::copy_nonoverlapping(first_word.as_ptr(), dst.add(1), N);
        std::ptr::copy_nonoverlapping(last_word.as_ptr(), dst.add(1 + last), N);
        dst.add(bytes.len() + 1).write(b'"');
        out.set_len(start + bytes.len() + 2);
    }
    true
}

#[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
#[inline]
fn write_short_unescaped(out: &mut Vec<u8>, bytes: &[u8]) -> bool {
    use std::arch::aarch64::{vceqq_u8, vdupq_n_u8, vld1q_u8, vmaxvq_u8, vorrq_u8, vst1q_u8};

    debug_assert!((16..=32).contains(&bytes.len()));
    unsafe {
        let last = bytes.len() - 16;
        let first_block = vld1q_u8(bytes.as_ptr());
        let last_block = vld1q_u8(bytes.as_ptr().add(last));
        let quotes = vdupq_n_u8(b'"');
        if vmaxvq_u8(vorrq_u8(
            vceqq_u8(first_block, quotes),
            vceqq_u8(last_block, quotes),
        )) != 0
        {
            return false;
        }
        out.reserve(bytes.len() + 2);
        let start = out.len();
        let dst = out.as_mut_ptr().add(start);
        dst.write(b'"');
        vst1q_u8(dst.add(1), first_block);
        vst1q_u8(dst.add(1 + last), last_block);
        dst.add(1 + bytes.len()).write(b'"');
        out.set_len(start + bytes.len() + 2);
    }
    true
}
