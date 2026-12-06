mod ascii;
pub(crate) mod dict;

use ascii::{append_field, compact_ascii_bytes};

use std::cell::RefCell;
use std::ffi::CStr;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::sync::critical_section::with_critical_section;
use pyo3::types::{PyDict, PyList, PyTuple};

use crate::py_writer::ascii::write_quoted_bytes;

// Only encoded text escapes the borrow. A nested encode gets an independent
// buffer and exceptionally wide records never pin thread-local storage.
thread_local! {
    static SINGLE_RECORD: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static SINGLE_WIDE: RefCell<WideRecord> = RefCell::new(WideRecord::default());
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
    let flags = field.iter().fold(0u8, |flags, &c| {
        let c = c.into();
        flags | u8::from(c == delim || matches!(c, 10 | 13)) | (u8::from(c == quote) << 1)
    });
    if flags != 0 {
        out.push(quote);
    }
    if flags & 2 == 0 {
        out.extend(field.iter().copied().map(Into::into));
        if flags != 0 {
            out.push(quote);
        }
        return;
    }
    // Bound excess scratch on a long field with only one embedded quote.
    let extra = if field.len() <= 256 {
        field.len()
    } else {
        field.iter().filter(|&&c| c.into() == quote).count()
    };
    out.reserve(field.len() + extra + 1);
    let start = out.len();
    unsafe {
        let dst = out.as_mut_ptr().add(start);
        let mut used = 0;
        for &c in field {
            let c = c.into();
            dst.add(used).write(c);
            dst.add(used + 1).write(c);
            used += 1 + usize::from(c == quote);
        }
        dst.add(used).write(quote);
        out.set_len(start + used + 1);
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
        let index = (bits.wrapping_mul(0x9E37_79B9_7F4A_7C15)
            >> (64 - FLOAT_CACHE_SIZE.trailing_zeros())) as usize;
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
    let mut needs_four = false;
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
                    _ => {
                        let field = std::slice::from_raw_parts(data.cast::<u32>(), length);
                        needs_four |= field.iter().any(|&c| c > 0xffff);
                        append_native_field(&mut wide.heap, field, delimiter);
                    }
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
        if needs_four {
            unsafe {
                let text = Bound::from_owned_ptr_or_err(
                    py,
                    ffi::PyUnicode_New(wide.heap.len() as _, 0x10ffff),
                )?;
                std::ptr::copy_nonoverlapping(
                    wide.heap.as_ptr(),
                    ffi::PyUnicode_4BYTE_DATA(text.as_ptr()),
                    wide.heap.len(),
                );
                return Ok(Some(text));
            }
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
    writer: &MinimalWriter,
    record: &mut Vec<u8>,
    wide: &mut WideRecord,
    floats: &mut Option<FloatSpellings>,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    let unicode_run = &writer.unicode_run;
    let delimiter = writer.delimiter;
    let ascii_flags = writer.ascii_flags;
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
        let mut ascii = true;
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
                if unsafe { ffi::PyUnicode_READY(item) } != 0 {
                    return Err(PyErr::fetch(py));
                }
                let field = if let Some(bytes) = unsafe { compact_ascii_bytes(item, ascii_flags) } {
                    bytes
                } else {
                    ascii = false;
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
                    unsafe { std::slice::from_raw_parts(ptr.cast(), size as usize) }
                };
                if col > 0 {
                    record.push(delimiter);
                }
                append_field(record, field, delimiter, false);
            }
            Ok(true)
        })?;
        if encoded {
            record.extend_from_slice(b"\r\n");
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
    ascii_flags: bool,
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

    fn can_batch(&self, py: Python<'_>) -> bool {
        if self.quote_strings.is_some()
            || !self.delimiter.is_ascii()
            || !self.ascii_flags
            || py.version_info().minor < 12
        {
            return false;
        }
        unsafe {
            if ffi::PyCFunction_Check(self.write.as_ptr()) == 0 {
                return false;
            }
            let method = &*self.write.as_ptr().cast::<ffi::PyCFunctionObject>();
            if method.m_self.is_null() {
                return false;
            }
            let class = ffi::Py_TYPE(method.m_self);
            if ffi::PyType_GetFlags(class) & ffi::Py_TPFLAGS_IMMUTABLETYPE == 0
                || CStr::from_ptr((*class).tp_name) != c"_io.StringIO"
            {
                return false;
            }

            // Ask the exact C type for its defining module. Python subclasses,
            // rebound instance methods and replacements in sys.modules cannot
            // establish this link to the built-in _io implementation.
            let module = ffi::PyType_GetModule(class);
            if module.is_null() {
                ffi::PyErr_Clear();
                return false;
            }
            if ffi::PyModule_CheckExact(module) == 0 {
                return false;
            }
            let definition = ffi::PyModule_GetDef(module);
            if definition.is_null() || CStr::from_ptr((*definition).m_name) != c"io" {
                return false;
            }
            // The module namespace is mutable. Compare key identities to avoid
            // invoking equality on a user-supplied dictionary key.
            let name = pyo3::intern!(py, "StringIO").as_ptr();
            let attrs = ffi::PyModule_GetDict(module);
            let mut pos = 0;
            let mut key = std::ptr::null_mut();
            let mut value = std::ptr::null_mut();
            loop {
                if ffi::PyDict_Next(attrs, &mut pos, &mut key, &mut value) == 0 {
                    return false;
                }
                if key == name {
                    if value != class.cast() {
                        return false;
                    }
                    break;
                }
            }
            let expected =
                ffi::PyDict_GetItem((*class).tp_dict, pyo3::intern!(py, "write").as_ptr());
            if expected.is_null() || ffi::Py_TYPE(expected) != &raw mut ffi::PyMethodDescr_Type {
                return false;
            }
            method.m_ml == (*expected.cast::<ffi::PyMethodDescrObject>()).d_method
        }
    }

    fn write_chunk(&self, py: Python<'_>, bytes: &[u8]) -> PyResult<()> {
        let text = unsafe { crate::py_util::new_compact_ascii_str(py, bytes)? };
        self.write
            .call1(py, (unsafe { Bound::<PyAny>::from_owned_ptr(py, text) },))?;
        Ok(())
    }

    fn flush_chunk(&self, py: Python<'_>, bytes: &mut Vec<u8>) -> PyResult<()> {
        if !bytes.is_empty() {
            if let Err(error) = self.write_chunk(py, bytes) {
                if !error.is_instance_of::<pyo3::exceptions::PyMemoryError>(py)
                    && !error.is_instance_of::<pyo3::exceptions::PyOverflowError>(py)
                {
                    return Err(error);
                }
                // StringIO checks/resizes before advancing the cursor. Replay at
                // record boundaries so an oversized chunk still commits its prefix.
                for row in bytes.split_inclusive(|&c| c == b'\n') {
                    self.write_chunk(py, row)?;
                }
            }
            bytes.clear();
        }
        Ok(())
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
            if self.delimiter.is_ascii()
                && self.unicode_run.load(Ordering::Relaxed) < UNICODE_RUN_THRESHOLD
                && let Some(text) = ascii::text_record(py, row, self)?
            {
                if self.unicode_run.load(Ordering::Relaxed) != 0 {
                    self.unicode_run.store(0, Ordering::Relaxed);
                }
                return self.write.call1(py, (text,));
            }
            let mut encode = |buffer: &mut Vec<u8>| -> PyResult<_> {
                let text = minimal_record(py, row, self, buffer, wide, floats)?;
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
        static MINOR: OnceLock<u8> = OnceLock::new();
        let minor = *MINOR.get_or_init(|| write.py().version_info().minor);
        Self {
            legacy_nul: minor < 11,
            ascii_flags: (10..=14).contains(&minor)
                && cfg!(all(
                    target_endian = "little",
                    any(target_arch = "x86_64", target_arch = "aarch64")
                ))
                && std::mem::size_of::<ffi::PyObject>() == 2 * std::mem::size_of::<usize>(),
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
        let encode = |wide: &mut WideRecord| self.write_record(&row, None, wide, &mut None);
        if self.unicode_run.load(Ordering::Relaxed) < UNICODE_RUN_THRESHOLD {
            return encode(&mut WideRecord::default());
        }
        SINGLE_WIDE
            .try_with(|cached| {
                let Ok(mut wide) = cached.try_borrow_mut() else {
                    return encode(&mut WideRecord::default());
                };
                let result = encode(&mut wide);
                if wide.heap.capacity() > 1024 {
                    *wide = WideRecord::default();
                }
                result
            })
            .unwrap_or_else(|_| encode(&mut WideRecord::default()))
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
        let mut items = rows.try_iter()?;
        if (rows.is_exact_instance_of::<PyList>() || rows.is_exact_instance_of::<PyTuple>())
            && self.fallback_depth.load(Ordering::Relaxed) == 0
            && self.can_batch(rows.py())
        {
            let py = rows.py();
            let mut chunk = Vec::new();
            let mut misses = 0;
            // Exact list/tuple iteration and compact str fields invoke no
            // Python callbacks. Flush before touching an unknown row.
            if chunk.try_reserve_exact(32 * 1024 + 2048).is_ok() {
                for row in items.by_ref() {
                    let row = row?;
                    let result = ascii::append_batch_row(py, &row, self, &mut chunk);
                    if matches!(result, Ok(true)) {
                        misses = 0;
                        if chunk.len() >= 32 * 1024 {
                            self.flush_chunk(py, &mut chunk)?;
                        }
                    } else {
                        self.flush_chunk(py, &mut chunk)?;
                        result?;
                        self.write_record(&row, Some(&mut buffer), &mut wide, &mut floats)?;
                        misses += 1;
                        if misses == 8 {
                            break;
                        }
                    }
                }
                self.flush_chunk(py, &mut chunk)?;
            }
        }
        for row in items {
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
