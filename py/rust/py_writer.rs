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

fn append_wide_field<T: Copy + Into<u32>>(out: &mut Vec<u32>, field: &[T], delimiter: u8) {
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

fn minimal_record<'py>(
    py: Python<'py>,
    row: &Bound<'py, PyAny>,
    delimiter: u8,
    record: &mut Vec<u8>,
    wide: &mut Vec<u32>,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    let is_list = row.is_exact_instance_of::<PyList>();
    if !is_list && !row.is_exact_instance_of::<PyTuple>() {
        return Ok(None);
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
                    // Use CPython's float repr, including exponent spelling and -0.0.
                    let chars = ffi::PyOS_double_to_string(
                        ffi::PyFloat_AS_DOUBLE(cell),
                        b'r' as std::ffi::c_char,
                        0,
                        ffi::Py_DTSF_ADD_DOT_0,
                        std::ptr::null_mut(),
                    );
                    if chars.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    append_field(
                        record,
                        CStr::from_ptr(chars).to_bytes(),
                        delimiter,
                        len == 1,
                    );
                    ffi::PyMem_Free(chars.cast());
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
    let (kind, data, length) = if wide.is_empty() {
        (
            ffi::PyUnicode_1BYTE_KIND,
            record.as_ptr().cast(),
            record.len(),
        )
    } else {
        wide.extend(record.drain(..).map(u32::from));
        (ffi::PyUnicode_4BYTE_KIND, wide.as_ptr().cast(), wide.len())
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
pub struct MinimalWriter {
    write: Py<PyAny>,
    fallback_row: OnceLock<Py<PyAny>>,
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
        wide: &mut Vec<u32>,
    ) -> PyResult<Py<PyAny>> {
        let py = row.py();
        if self.fallback_depth.load(Ordering::Relaxed) == 0
            && let Some(text) = minimal_record(py, row, self.delimiter, buffer, wide)?
            // Python 3.10 treats NUL as its absent escape character.
            && !(self.legacy_nul && (memchr::memchr(0, buffer).is_some() || wide.contains(&0)))
        {
            return self.write.call1(py, (text,));
        }

        // A cell conversion or row iterator can call back into this writer.
        // Those writes must share the in-progress stdlib record buffer.
        let fallback = if let Some(writerow) = self.fallback_row.get() {
            writerow
        } else {
            let writerow = self
                .fallback_factory
                .call1(py, (self.write.bind(py), self.dialect.bind(py)))?;
            self.fallback_row.get_or_init(|| writerow)
        };
        self.fallback_depth.fetch_add(1, Ordering::Relaxed);
        let result = fallback.call1(py, (row,));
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
            fallback_row: fallback_row.map(OnceLock::from).unwrap_or_default(),
            fallback_factory,
            fallback_depth: AtomicUsize::new(0),
            dialect,
            delimiter,
        }
    }

    #[pyo3(signature = (row, /))]
    fn writerow(&self, row: &Bound<'_, PyAny>) -> PyResult<Py<PyAny>> {
        self.write_record(row, &mut Vec::with_capacity(256), &mut Vec::new())
    }

    #[pyo3(signature = (rows, /))]
    fn writerows(&self, rows: &Bound<'_, PyAny>) -> PyResult<()> {
        // Local storage allows write callbacks to reenter this same writer.
        let mut buffer = Vec::with_capacity(256);
        let mut wide = Vec::new();
        for row in rows.try_iter()? {
            let row = row?;
            let result = self.write_record(&row, &mut buffer, &mut wide);
            drop(row);
            drop(result?);
        }
        Ok(())
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        visit.call(&self.write)?;
        visit.call(&self.fallback_factory)?;
        if let Some(writerow) = self.fallback_row.get() {
            visit.call(writerow)?;
        }
        visit.call(&self.dialect)
    }
}
