use std::ffi::CStr;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering};

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::sync::critical_section::with_critical_section;
use pyo3::types::{PyList, PyTuple};

use crate::core::encode::write_quoted_bytes;

#[inline]
fn append_field(record: &mut Vec<u8>, bytes: &[u8], delimiter: u8, single: bool) {
    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    if (8..=32).contains(&bytes.len()) {
        append_short(record, bytes, delimiter);
        return;
    }
    if (single && bytes.is_empty())
        || bytes
            .iter()
            .any(|&c| c == delimiter || matches!(c, b'"' | b'\r' | b'\n'))
    {
        write_quoted_bytes(record, bytes);
    } else {
        record.extend_from_slice(bytes);
    }
}

// Compare and copy the same overlapping loads. ASCII delimiter, CR, LF,
// and quote are the only bytes that require quoting in this dialect.
#[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
#[inline]
fn append_short(out: &mut Vec<u8>, field: &[u8], delim: u8) {
    use std::arch::aarch64::{
        vceqq_u8, vcombine_u8, vdupq_n_u8, vld1_u8, vld1q_u8, vmaxvq_u8, vorrq_u8, vst1_u8,
        vst1q_u8,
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
        if len >= 16 {
            let a = vld1q_u8(field.as_ptr());
            let b = vld1q_u8(field.as_ptr().add(len - 16));
            if vmaxvq_u8(vorrq_u8(test(a), test(b))) == 0 {
                out.reserve(len);
                let pos = out.len();
                let dst = out.as_mut_ptr().add(pos);
                vst1q_u8(dst, a);
                vst1q_u8(dst.add(len - 16), b);
                out.set_len(pos + len);
                return;
            }
        } else {
            let a = vld1_u8(field.as_ptr());
            let b = vld1_u8(field.as_ptr().add(len - 8));
            if vmaxvq_u8(test(vcombine_u8(a, b))) == 0 {
                out.reserve(len);
                let pos = out.len();
                let dst = out.as_mut_ptr().add(pos);
                vst1_u8(dst, a);
                vst1_u8(dst.add(len - 8), b);
                out.set_len(pos + len);
                return;
            }
        }
    }
    write_quoted_bytes(out, field);
}

#[derive(Default)]
struct WideRecord {
    inline: [u32; 16],
    inline_len: usize,
    heap: Vec<u32>,
}

impl WideRecord {
    fn clear(&mut self) {
        self.inline_len = 0;
        self.heap.clear();
    }

    fn as_slice(&self) -> &[u32] {
        if self.heap.capacity() == 0 {
            &self.inline[..self.inline_len]
        } else {
            &self.heap
        }
    }

    fn extend(&mut self, points: impl ExactSizeIterator<Item = u32>) {
        if self.heap.capacity() == 0 {
            let end = self.inline_len + points.len();
            if end <= self.inline.len() {
                for (slot, point) in self.inline[self.inline_len..end].iter_mut().zip(points) {
                    *slot = point;
                }
                self.inline_len = end;
                return;
            }
            self.heap.reserve(end);
            self.heap.extend_from_slice(&self.inline[..self.inline_len]);
        }
        self.heap.extend(points);
    }

    fn push(&mut self, point: u32) {
        self.extend(std::iter::once(point));
    }
}

fn append_wide_field<T: Copy + Into<u32>>(out: &mut WideRecord, field: &[T], delimiter: u8) {
    let points = field.iter().copied().map(Into::<u32>::into);
    let quote = u32::from(b'"');
    if points
        .clone()
        .any(|c| c == u32::from(delimiter) || matches!(c, 10 | 13 | 34))
    {
        out.push(quote);
        for c in points {
            out.push(c);
            if c == quote {
                out.push(c);
            }
        }
        out.push(quote);
    } else {
        out.extend(points);
    }
}

const FLOAT_CACHE_SIZE: usize = 512;
const FLOAT_WARMUP: usize = 128;
const FLOAT_MISS_LIMIT: usize = 128;

#[derive(Clone, Copy, Default)]
struct CachedFloatSpelling {
    bits: u64,
    length: usize,
    bytes: [u8; 32],
}

#[derive(Default)]
struct FloatSpellings {
    slots: Vec<CachedFloatSpelling>,
    misses: usize,
    warmup_left: usize,
}

fn append_python_float(
    py: Python<'_>,
    out: &mut Vec<u8>,
    value: f64,
    delimiter: u8,
    single: bool,
    cache: &mut Option<FloatSpellings>,
) -> PyResult<()> {
    let bits = value.to_bits();
    let slot = if let Some(cache) = cache.as_mut().and_then(|cache| {
        if cache.warmup_left != 0 {
            cache.warmup_left -= 1;
            return None;
        }
        (cache.misses < FLOAT_MISS_LIMIT).then_some(cache)
    }) {
        if cache.slots.is_empty() {
            cache
                .slots
                .resize(FLOAT_CACHE_SIZE, CachedFloatSpelling::default());
        }
        let index = crate::core::float_slot::<FLOAT_CACHE_SIZE>(bits);
        let slot = &mut cache.slots[index];
        if slot.length != 0 && slot.bits == bits {
            cache.misses = 0;
            append_field(out, &slot.bytes[..slot.length], delimiter, single);
            return Ok(());
        }
        cache.misses += 1;
        Some(slot)
    } else {
        None
    };

    // Use CPython's float repr, including exponent spelling and -0.0.
    let chars = unsafe {
        ffi::PyOS_double_to_string(
            value,
            b'r' as std::ffi::c_char,
            0,
            ffi::Py_DTSF_ADD_DOT_0,
            std::ptr::null_mut(),
        )
    };
    if chars.is_null() {
        return Err(PyErr::fetch(py));
    }
    let bytes = unsafe { CStr::from_ptr(chars).to_bytes() };
    if let Some(slot) = slot
        && bytes.len() <= slot.bytes.len()
    {
        slot.bits = bits;
        slot.length = bytes.len();
        slot.bytes[..slot.length].copy_from_slice(bytes);
    }
    append_field(out, bytes, delimiter, single);
    unsafe { ffi::PyMem_Free(chars.cast()) };
    Ok(())
}

fn minimal_record<'py>(
    py: Python<'py>,
    row: &Bound<'py, PyAny>,
    delimiter: u8,
    record: &mut Vec<u8>,
    wide: &mut WideRecord,
    floats: &mut Option<FloatSpellings>,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    let is_list = row.is_exact_instance_of::<PyList>();
    if !is_list && !row.is_exact_instance_of::<PyTuple>() {
        return Ok(None);
    }

    // For text tables one UTF-8 lookup supplies both the bytes and the size.
    // Keep the code point writer for lone surrogates and heterogeneous rows.
    let count = unsafe {
        if is_list {
            ffi::PyList_GET_SIZE(row.as_ptr())
        } else {
            ffi::PyTuple_GET_SIZE(row.as_ptr())
        }
    };
    if count >= 5 && delimiter.is_ascii() {
        record.clear();
        record.reserve(256);
        wide.clear();
        let encoded = with_critical_section(row, || -> PyResult<bool> {
            let len = unsafe {
                if is_list {
                    ffi::PyList_GET_SIZE(row.as_ptr())
                } else {
                    ffi::PyTuple_GET_SIZE(row.as_ptr())
                }
            };
            if len < 5 {
                return Ok(false);
            }
            for col in 0..len {
                let item = unsafe {
                    if is_list {
                        ffi::PyList_GET_ITEM(row.as_ptr(), col)
                    } else {
                        ffi::PyTuple_GET_ITEM(row.as_ptr(), col)
                    }
                };
                if unsafe { ffi::PyUnicode_CheckExact(item) } == 0 {
                    return Ok(false);
                }
                let mut size = 0;
                let ptr = unsafe { ffi::PyUnicode_AsUTF8AndSize(item, &mut size) };
                if ptr.is_null() {
                    let err = PyErr::fetch(py);
                    if err.is_instance_of::<pyo3::exceptions::PyUnicodeEncodeError>(py) {
                        return Ok(false);
                    }
                    return Err(err);
                }
                let field = unsafe { std::slice::from_raw_parts(ptr.cast(), size as usize) };
                if col > 0 {
                    record.push(delimiter);
                }
                append_field(record, field, delimiter, false);
            }
            Ok(true)
        })?;
        if encoded {
            record.extend_from_slice(b"\r\n");
            let text = unsafe { crate::py_util::new_field_str(py, record, record.is_ascii())? };
            return Ok(Some(unsafe { Bound::from_owned_ptr(py, text) }));
        }
    }

    // Hold the row across borrowing its items. No Python code runs until
    // these borrows end, including for rows that need the stdlib fallback.
    record.clear();
    wide.clear();
    let supported = with_critical_section(row, || -> PyResult<bool> {
        let r = row.as_ptr();
        let len = unsafe {
            if is_list {
                ffi::PyList_GET_SIZE(r)
            } else {
                ffi::PyTuple_GET_SIZE(r)
            }
        };
        for column in 0..len {
            let cell = unsafe {
                if is_list {
                    ffi::PyList_GET_ITEM(r, column)
                } else {
                    ffi::PyTuple_GET_ITEM(r, column)
                }
            };
            if column > 0 {
                record.push(delimiter);
            }
            let mut integer = itoa::Buffer::new();
            let bytes = unsafe {
                if cell == ffi::Py_None() {
                    &[][..]
                } else if ffi::PyUnicode_CheckExact(cell) != 0 {
                    if ffi::PyUnicode_READY(cell) != 0 {
                        return Err(PyErr::fetch(py));
                    }
                    let kind = ffi::PyUnicode_KIND(cell);
                    let data = ffi::PyUnicode_DATA(cell);
                    let length = ffi::PyUnicode_GET_LENGTH(cell) as usize;
                    if kind != ffi::PyUnicode_1BYTE_KIND {
                        // Narrow fields stay in the byte buffer until a wide
                        // field needs them. Preserve every Unicode code point.
                        wide.extend(record.drain(..).map(u32::from));
                        if kind == ffi::PyUnicode_2BYTE_KIND {
                            let field = std::slice::from_raw_parts(data.cast::<u16>(), length);
                            append_wide_field(wide, field, delimiter);
                        } else {
                            let field = std::slice::from_raw_parts(data.cast::<u32>(), length);
                            append_wide_field(wide, field, delimiter);
                        }
                        continue;
                    }
                    std::slice::from_raw_parts(data.cast::<u8>(), length)
                } else if cell == ffi::Py_True() {
                    b"True"
                } else if cell == ffi::Py_False() {
                    b"False"
                } else if ffi::PyLong_CheckExact(cell) != 0 {
                    let mut overflow = 0;
                    let n = ffi::PyLong_AsLongLongAndOverflow(cell, &mut overflow);
                    if overflow != 0 {
                        return Ok(false);
                    }
                    integer.format(n).as_bytes()
                } else if ffi::PyFloat_CheckExact(cell) != 0 {
                    append_python_float(
                        py,
                        record,
                        ffi::PyFloat_AS_DOUBLE(cell),
                        delimiter,
                        len == 1,
                        floats,
                    )?;
                    continue;
                } else {
                    return Ok(false);
                }
            };
            append_field(record, bytes, delimiter, len == 1);
        }
        Ok(true)
    })?;
    if !supported {
        return Ok(None);
    }
    record.extend_from_slice(b"\r\n");
    let (kind, data, length) = if wide.as_slice().is_empty() {
        (
            ffi::PyUnicode_1BYTE_KIND,
            record.as_ptr().cast(),
            record.len(),
        )
    } else {
        wide.extend(record.drain(..).map(u32::from));
        let points = wide.as_slice();
        (
            ffi::PyUnicode_4BYTE_KIND,
            points.as_ptr().cast(),
            points.len(),
        )
    };
    unsafe {
        Bound::from_owned_ptr_or_err(
            py,
            ffi::PyUnicode_FromKindAndData(kind as i32, data, length as ffi::Py_ssize_t),
        )
        .map(Some)
    }
}

#[pyclass(frozen)]
struct WriterTarget {
    #[pyo3(get)]
    write: Py<PyAny>,
}

enum Fallback {
    // A custom factory's bound method is captured at writer construction.
    BoundRow(Py<PyAny>),
    Native(Py<PyAny>),
}
#[pyclass(frozen)]
pub struct MinimalWriter {
    write: Py<PyAny>,
    fallback_row: OnceLock<Fallback>,
    fallback_factory: Py<PyAny>,
    fallback_depth: AtomicUsize,
    #[pyo3(get)]
    dialect: Py<PyAny>,
    delimiter: u8,
    legacy_nul: bool,
}

impl MinimalWriter {
    fn write_record(
        &self,
        row: &Bound<'_, PyAny>,
        buffer: &mut Vec<u8>,
        wide: &mut WideRecord,
        floats: &mut Option<FloatSpellings>,
    ) -> PyResult<Py<PyAny>> {
        let py = row.py();
        if self.fallback_depth.load(Ordering::Relaxed) == 0
            && let Some(text) = minimal_record(py, row, self.delimiter, buffer, wide, floats)?
            // Python 3.10 treats NUL as its absent escape character.
            && !(self.legacy_nul && (memchr::memchr(0, buffer).is_some() || wide.as_slice().contains(&0)))
        {
            return self.write.call1(py, (text,));
        }

        // A cell conversion or row iterator can call back into this writer.
        // Those writes must share the in-progress stdlib record buffer.
        let fallback = if let Some(writerow) = self.fallback_row.get() {
            writerow
        } else {
            // The stdlib only retains the target's write callable. The original
            // file may have changed its write attribute since construction.
            let target = Py::new(
                py,
                WriterTarget {
                    write: self.write.clone_ref(py),
                },
            )?;
            let writer = self
                .fallback_factory
                .call1(py, (target, self.dialect.bind(py)))?;
            self.fallback_row.get_or_init(|| Fallback::Native(writer))
        };
        self.fallback_depth.fetch_add(1, Ordering::Relaxed);
        let result = match fallback {
            Fallback::BoundRow(method) => method.call1(py, (row,)),
            Fallback::Native(writer) => {
                writer.call_method1(py, pyo3::intern!(py, "writerow"), (row,))
            }
        };
        self.fallback_depth.fetch_sub(1, Ordering::Relaxed);
        result
    }
}

#[pymethods]
impl MinimalWriter {
    #[new]
    #[pyo3(signature = (write, dialect, delimiter, fallback_factory, fallback_row=None))]
    fn new(
        py: Python<'_>,
        write: Py<PyAny>,
        dialect: Py<PyAny>,
        delimiter: u8,
        fallback_factory: Py<PyAny>,
        fallback_row: Option<Py<PyAny>>,
    ) -> Self {
        static LEGACY_NUL: OnceLock<bool> = OnceLock::new();
        Self {
            legacy_nul: *LEGACY_NUL.get_or_init(|| py.version_info().minor < 11),
            write,
            fallback_row: fallback_row
                .map(Fallback::BoundRow)
                .map(OnceLock::from)
                .unwrap_or_default(),
            fallback_factory,
            fallback_depth: AtomicUsize::new(0),
            dialect,
            delimiter,
        }
    }

    #[pyo3(signature = (row, /))]
    fn writerow(&self, row: &Bound<'_, PyAny>) -> PyResult<Py<PyAny>> {
        self.write_record(row, &mut Vec::new(), &mut WideRecord::default(), &mut None)
    }

    #[pyo3(signature = (rows, /))]
    fn writerows(&self, rows: &Bound<'_, PyAny>) -> PyResult<()> {
        // Local storage allows write callbacks to reenter this same writer.
        let mut buffer = Vec::with_capacity(256);
        let mut wide = WideRecord::default();
        // No Python objects or row references survive a write callback.
        let mut floats = Some(FloatSpellings {
            warmup_left: FLOAT_WARMUP,
            ..FloatSpellings::default()
        });
        for row in rows.try_iter()? {
            let row = row?;
            let result = self.write_record(&row, &mut buffer, &mut wide, &mut floats);
            drop(row);
            drop(result?);
        }
        Ok(())
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        visit.call(&self.write)?;
        visit.call(&self.fallback_factory)?;
        if let Some(Fallback::BoundRow(obj) | Fallback::Native(obj)) = self.fallback_row.get() {
            visit.call(obj)?;
        }
        visit.call(&self.dialect)
    }
}
