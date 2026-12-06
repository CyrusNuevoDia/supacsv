pub(crate) mod dict;

use std::cell::RefCell;
use std::ffi::CStr;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::sync::critical_section::with_critical_section;
use pyo3::types::{PyDict, PyList, PyTuple};

use crate::core::encode::write_quoted_bytes;

// Only encoded text escapes the borrow. A nested encode gets an independent
// buffer and exceptionally wide records never pin thread-local storage.
thread_local! {
    static SINGLE_RECORD: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn with_record_buffer<R>(mut encode: impl FnMut(&mut Vec<u8>) -> R) -> R {
    SINGLE_RECORD
        .try_with(|cached| {
            let Ok(mut buffer) = cached.try_borrow_mut() else {
                return encode(&mut Vec::new());
            };
            let result = encode(&mut buffer);
            if buffer.capacity() > 4096 {
                *buffer = Vec::new();
            } else {
                buffer.clear();
            }
            result
        })
        .unwrap_or_else(|_| encode(&mut Vec::new()))
}

#[inline]
fn append_field(record: &mut Vec<u8>, bytes: &[u8], delimiter: u8, single: bool) {
    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    if bytes.len() >= 4 {
        append_simd_field(record, bytes, delimiter);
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

// The two overlapping loads cover a short field and can also copy it. For
// longer fields, reduce the comparison masks before deciding whether to quote.
#[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
#[inline]
fn append_simd_field(out: &mut Vec<u8>, field: &[u8], delim: u8) {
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
        if len > 32 {
            let mut pos = 0;
            let mut mask = vdupq_n_u8(0);
            while pos + 16 < len {
                mask = vorrq_u8(mask, test(vld1q_u8(field.as_ptr().add(pos))));
                pos += 16;
            }
            mask = vorrq_u8(mask, test(vld1q_u8(field.as_ptr().add(len - 16))));
            if vmaxvq_u8(mask) == 0 {
                out.extend_from_slice(field);
                return;
            }
        } else if len >= 16 {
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
        } else if len >= 8 {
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
        } else {
            let a = field.as_ptr().cast::<u32>().read_unaligned();
            let b = field.as_ptr().add(len - 4).cast::<u32>().read_unaligned();
            let both = vcreate_u8((a as u64) | ((b as u64) << 32));
            if vmaxvq_u8(test(vcombine_u8(both, both))) == 0 {
                out.reserve(len);
                let pos = out.len();
                let dst = out.as_mut_ptr().add(pos);
                dst.cast::<u32>().write_unaligned(a);
                dst.add(len - 4).cast::<u32>().write_unaligned(b);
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

#[inline]
fn append_native_field<T: Copy + Into<u32>>(out: &mut Vec<u32>, field: &[T], delimiter: u8) {
    let quote = u32::from(b'"');
    let delim = u32::from(delimiter);
    if !field.iter().any(|&c| {
        let c = c.into();
        c == delim || matches!(c, 10 | 13 | 34)
    }) {
        out.extend(field.iter().copied().map(Into::into));
        return;
    }
    out.push(quote);
    let mut start = 0;
    for (i, &c) in field.iter().enumerate() {
        if c.into() == quote {
            out.extend(field[start..i].iter().copied().map(Into::into));
            out.extend([quote, quote]);
            start = i + 1;
        }
    }
    out.extend(field[start..].iter().copied().map(Into::into));
    out.push(quote);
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

const UNICODE_RUN_THRESHOLD: u8 = 8;

// Keep the Unicode table loop out of the common ASCII writer's instruction path.
#[inline(never)]
fn native_text_record<'py>(
    py: Python<'py>,
    row: &Bound<'py, PyAny>,
    is_list: bool,
    delimiter: u8,
    wide: &mut WideRecord,
    unicode_run: &AtomicU8,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    wide.clear();
    wide.heap.reserve(256);
    let mut all_one_byte = true;
    let encoded = with_critical_section(row, || -> PyResult<bool> {
        let r = row.as_ptr();
        let len = unsafe {
            if is_list {
                ffi::PyList_GET_SIZE(r)
            } else {
                ffi::PyTuple_GET_SIZE(r)
            }
        };
        if len < 5 {
            return Ok(false);
        }
        for col in 0..len {
            let cell = unsafe {
                if is_list {
                    ffi::PyList_GET_ITEM(r, col)
                } else {
                    ffi::PyTuple_GET_ITEM(r, col)
                }
            };
            if unsafe { ffi::PyUnicode_CheckExact(cell) } == 0 {
                return Ok(false);
            }
            unsafe {
                if ffi::PyUnicode_READY(cell) != 0 {
                    return Err(PyErr::fetch(py));
                }
                let kind = ffi::PyUnicode_KIND(cell);
                let data = ffi::PyUnicode_DATA(cell);
                let length = ffi::PyUnicode_GET_LENGTH(cell) as usize;
                all_one_byte &= kind == ffi::PyUnicode_1BYTE_KIND;
                if col != 0 {
                    wide.heap.push(delimiter.into());
                }
                match kind {
                    ffi::PyUnicode_1BYTE_KIND => append_native_field(
                        &mut wide.heap,
                        std::slice::from_raw_parts(data.cast::<u8>(), length),
                        delimiter,
                    ),
                    ffi::PyUnicode_2BYTE_KIND => append_native_field(
                        &mut wide.heap,
                        std::slice::from_raw_parts(data.cast::<u16>(), length),
                        delimiter,
                    ),
                    _ => append_native_field(
                        &mut wide.heap,
                        std::slice::from_raw_parts(data.cast::<u32>(), length),
                        delimiter,
                    ),
                }
            }
        }
        Ok(true)
    })?;
    if encoded {
        wide.heap.extend([u32::from(b'\r'), u32::from(b'\n')]);
        if all_one_byte && wide.heap.iter().all(|&c| c < 128) {
            unicode_run.store(0, Ordering::Relaxed);
        }
        return unsafe {
            Bound::from_owned_ptr_or_err(
                py,
                ffi::PyUnicode_FromKindAndData(
                    ffi::PyUnicode_4BYTE_KIND as _,
                    wide.heap.as_ptr().cast(),
                    wide.heap.len() as _,
                ),
            )
            .map(Some)
        };
    }
    Ok(None)
}

fn minimal_record<'py>(
    py: Python<'py>,
    row: &Bound<'py, PyAny>,
    unicode_run: &AtomicU8,
    delimiter: u8,
    record: &mut Vec<u8>,
    wide: &mut WideRecord,
    floats: &mut Option<FloatSpellings>,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    let is_list = row.is_exact_instance_of::<PyList>();
    if !is_list && !row.is_exact_instance_of::<PyTuple>() {
        return Ok(None);
    }

    // A run of non-ASCII records signals a text table whose source strings
    // would retain UTF-8 caches. Isolated accents stay on the byte path.
    let count = unsafe {
        if is_list {
            ffi::PyList_GET_SIZE(row.as_ptr())
        } else {
            ffi::PyTuple_GET_SIZE(row.as_ptr())
        }
    };
    let run = unicode_run.load(Ordering::Relaxed);
    if count >= 5 && delimiter.is_ascii() && run < UNICODE_RUN_THRESHOLD {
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
                        unicode_run.store(UNICODE_RUN_THRESHOLD, Ordering::Relaxed);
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
            let ascii = record.is_ascii();
            if !ascii {
                unicode_run.store(run + 1, Ordering::Relaxed);
            } else if run != 0 {
                unicode_run.store(0, Ordering::Relaxed);
            }
            let text = unsafe { crate::py_util::new_field_str(py, record, ascii)? };
            return Ok(Some(unsafe { Bound::from_owned_ptr(py, text) }));
        }
    } else if count >= 5 && delimiter.is_ascii() {
        record.clear();
        if let Some(text) = native_text_record(py, row, is_list, delimiter, wide, unicode_run)? {
            return Ok(Some(text));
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

#[pyclass(frozen)]
pub struct MinimalWriter {
    write: Py<PyAny>,
    fallback: OnceLock<Py<PyAny>>,
    fallback_factory: Py<PyAny>,
    fallback_depth: AtomicUsize,
    delimiter: u8,
    legacy_nul: bool,
    quote_strings: Option<bool>,
    escapechar: Option<u8>,
    lf: bool,
    unicode_run: AtomicU8,
}

/// With no explicit dialect, _csv uses fresh built-in defaults and ignores the registry.
#[pyfunction]
pub fn default_writer(target: &Bound<'_, PyAny>, factory: Py<PyAny>) -> PyResult<MinimalWriter> {
    let py = target.py();
    let write = target
        .getattr_opt(pyo3::intern!(py, "write"))?
        .filter(|method| method.is_callable())
        .ok_or_else(|| {
            pyo3::exceptions::PyTypeError::new_err("argument 1 must have a \"write\" method")
        })?;
    Ok(MinimalWriter::new(
        write, factory, 44, None, None, None, false,
    ))
}

impl MinimalWriter {
    fn fallback(&self, py: Python<'_>) -> PyResult<&Py<PyAny>> {
        if let Some(writer) = self.fallback.get() {
            return Ok(writer);
        }
        // The caller can replace the file's write method after construction.
        let target = Py::new(
            py,
            WriterTarget {
                write: self.write.clone_ref(py),
            },
        )?;
        let writer = self.fallback_factory.call1(py, (target,))?;
        Ok(self.fallback.get_or_init(|| writer))
    }

    fn write_record(
        &self,
        row: &Bound<'_, PyAny>,
        buffer: Option<&mut Vec<u8>>,
        wide: &mut WideRecord,
        floats: &mut Option<FloatSpellings>,
    ) -> PyResult<Py<PyAny>> {
        let py = row.py();
        if self.quote_strings.is_none() && self.fallback_depth.load(Ordering::Relaxed) == 0 {
            let mut encode = |buffer: &mut Vec<u8>| -> PyResult<_> {
                let text = minimal_record(
                    py,
                    row,
                    &self.unicode_run,
                    self.delimiter,
                    buffer,
                    wide,
                    floats,
                )?;
                // Python 3.10 treats NUL as its absent escape character.
                Ok(text.filter(|_| {
                    !(self.legacy_nul
                        && (memchr::memchr(0, buffer).is_some() || wide.as_slice().contains(&0)))
                }))
            };
            let text = match buffer {
                Some(buffer) => encode(buffer)?,
                None => with_record_buffer(encode)?,
            };
            if let Some(text) = text {
                return self.write.call1(py, (text,));
            }
        }

        // A cell conversion or row iterator can call back into this writer.
        // Those writes must share the in-progress stdlib record buffer.
        let fallback = self.fallback(py)?;
        self.fallback_depth.fetch_add(1, Ordering::Relaxed);
        let result = fallback.call_method1(py, pyo3::intern!(py, "writerow"), (row,));
        self.fallback_depth.fetch_sub(1, Ordering::Relaxed);
        result
    }
}

#[pymethods]
impl MinimalWriter {
    #[new]
    #[pyo3(signature = (write, fallback_factory, delimiter=44, fallback=None, *, quote_strings=None, escapechar=None, lf=false))]
    fn new(
        write: Bound<'_, PyAny>,
        fallback_factory: Py<PyAny>,
        delimiter: u8,
        fallback: Option<Py<PyAny>>,
        quote_strings: Option<bool>,
        escapechar: Option<u8>,
        lf: bool,
    ) -> Self {
        static LEGACY_NUL: OnceLock<bool> = OnceLock::new();
        Self {
            legacy_nul: *LEGACY_NUL.get_or_init(|| write.py().version_info().minor < 11),
            write: write.unbind(),
            fallback: fallback.map(OnceLock::from).unwrap_or_default(),
            fallback_factory,
            fallback_depth: AtomicUsize::new(0),
            quote_strings,
            escapechar,
            lf,
            unicode_run: AtomicU8::new(0),
            delimiter,
        }
    }

    #[getter]
    fn dialect(&self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        self.fallback(py)?.getattr(py, pyo3::intern!(py, "dialect"))
    }

    #[pyo3(signature = (*args, **kwargs))]
    fn writerow(
        &self,
        args: &Bound<'_, PyTuple>,
        kwargs: Option<&Bound<'_, PyDict>>,
    ) -> PyResult<Py<PyAny>> {
        if args.len() != 1 || kwargs.is_some_and(|kw| !kw.is_empty()) {
            let py = args.py();
            return self
                .fallback(py)?
                .call_method(py, pyo3::intern!(py, "writerow"), args, kwargs);
        }
        let row = args.get_borrowed_item(0)?;
        self.write_record(&row, None, &mut WideRecord::default(), &mut None)
    }

    #[pyo3(signature = (*args, **kwargs))]
    fn writerows(
        &self,
        args: &Bound<'_, PyTuple>,
        kwargs: Option<&Bound<'_, PyDict>>,
    ) -> PyResult<()> {
        if args.len() != 1 || kwargs.is_some_and(|kw| !kw.is_empty()) {
            let py = args.py();
            self.fallback(py)?
                .call_method(py, pyo3::intern!(py, "writerows"), args, kwargs)?;
            return Ok(());
        }
        let rows = args.get_borrowed_item(0)?;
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
            let result = self.write_record(&row, Some(&mut buffer), &mut wide, &mut floats);
            drop(row);
            drop(result?);
        }
        Ok(())
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        visit.call(&self.write)?;
        visit.call(&self.fallback_factory)?;
        if let Some(writer) = self.fallback.get() {
            visit.call(writer)?;
        }
        Ok(())
    }
}
