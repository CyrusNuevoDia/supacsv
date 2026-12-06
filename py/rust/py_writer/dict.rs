mod settings;

use super::{MinimalWriter, WideRecord, append_field};
use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::sync::critical_section::{with_critical_section, with_critical_section2};
use pyo3::types::PyDict;
use settings::Settings;
use std::ptr;
use std::sync::atomic::Ordering;

// PyO3 does not wrap the public CPython bound-method accessors.
unsafe extern "C" {
    fn PyMethod_Function(method: *mut ffi::PyObject) -> *mut ffi::PyObject;
    fn PyMethod_Self(method: *mut ffi::PyObject) -> *mut ffi::PyObject;
}

#[pyclass(frozen)]
pub(crate) struct DictWriterDispatch {
    canonical: Py<PyAny>,
    base: Py<PyAny>,
    mro: Py<PyAny>,
    converter: Py<PyAny>,
    method_type: Py<PyAny>,
    csv_writer: Py<PyAny>,
}

#[pymethods]
impl DictWriterDispatch {
    #[new]
    fn new(
        py: Python<'_>,
        canonical: Py<PyAny>,
        base: Py<PyAny>,
        converter: Py<PyAny>,
        method_type: Py<PyAny>,
        csv_writer: Py<PyAny>,
    ) -> PyResult<Self> {
        let mro = canonical.getattr(py, "__mro__")?;
        Ok(Self {
            canonical,
            base,
            mro,
            converter,
            method_type,
            csv_writer,
        })
    }

    fn writerow<'py>(
        &self,
        owner: &Bound<'py, PyAny>,
        rowdict: Bound<'py, PyAny>,
    ) -> PyResult<Py<PyAny>> {
        let py = owner.py();
        let writer = owner.getattr(pyo3::intern!(py, "writer"))?;
        let native = writer.cast_exact::<MinimalWriter>().ok();
        let standard = writer.get_type_ptr().cast() == self.csv_writer.as_ptr();
        if owner.get_type_ptr().cast() == self.canonical.as_ptr() && (native.is_some() || standard)
        {
            // Bind through the instance. A descriptor may do arbitrary work
            // when bound, including returning a method on a different owner.
            let convert = owner.getattr(pyo3::intern!(py, "_dict_to_list"))?;
            let regular = convert.get_type_ptr().cast() == self.method_type.as_ptr()
                && unsafe {
                    PyMethod_Function(convert.as_ptr()) == self.converter.as_ptr()
                        && PyMethod_Self(convert.as_ptr()) == owner.as_ptr()
                };
            if regular
                && let Some(native) = native
                && let Some(text) = native.get().try_dict_text(self, owner, &rowdict, None)?
            {
                return native.get().write.call1(py, (text,));
            }
            let values = if regular && native.is_none_or(|w| w.get().quote_strings.is_some()) {
                self.values(owner, &convert, &rowdict)?
            } else {
                convert.call1((rowdict,))?
            };
            return Ok(writer
                .call_method1(pyo3::intern!(py, "writerow"), (values,))?
                .unbind());
        }
        // Custom targets can change the converter while binding writerow.
        let write = writer.getattr(pyo3::intern!(py, "writerow"))?;
        let values = owner.call_method1(pyo3::intern!(py, "_dict_to_list"), (rowdict,))?;
        Ok(write.call1((values,))?.unbind())
    }

    fn attrs<'py>(&self, owner: &Bound<'py, PyAny>) -> PyResult<Option<Bound<'py, PyDict>>> {
        settings::attrs(self, owner, true)
    }

    fn header(
        &self,
        owner: &Bound<'_, PyAny>,
        writer: &MinimalWriter,
        fallback: &Bound<'_, PyAny>,
    ) -> PyResult<Py<PyAny>> {
        writer.write_dict_header(self, owner, fallback)
    }

    fn writerows(
        &self,
        owner: &Bound<'_, PyAny>,
        writer: &MinimalWriter,
        convert: &Bound<'_, PyAny>,
        rows: &Bound<'_, PyAny>,
    ) -> PyResult<()> {
        let py = owner.py();
        let mut buffer = Vec::with_capacity(256);
        let mut wide = WideRecord::default();
        for row in rows.try_iter()? {
            let row = row?;
            if let Some(text) = writer.try_dict_text(self, owner, &row, Some(&mut buffer))? {
                drop(row);
                writer.write.call1(py, (text,))?;
            } else {
                // map(self._dict_to_list, rows) treats StopIteration from
                // the converter as EOF. A sink can independently raise it.
                let values = if writer.quote_strings.is_some() {
                    self.values(owner, convert, &row)
                } else {
                    convert.call1((&row,))
                };
                let values = match values {
                    Ok(values) => values,
                    Err(err) if err.is_instance_of::<pyo3::exceptions::PyStopIteration>(py) => {
                        break;
                    }
                    Err(err) => return Err(err),
                };
                drop(row);
                writer.write_record(&values, Some(&mut buffer), &mut wide, &mut None)?;
            }
        }
        Ok(())
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        visit.call(&self.canonical)?;
        visit.call(&self.base)?;
        visit.call(&self.mro)?;
        visit.call(&self.converter)?;
        visit.call(&self.method_type)?;
        visit.call(&self.csv_writer)
    }

    // Let _csv encode nonminimal dialects. When all fields are ordinary values
    // in the declared order, its input is simply the dictionary's values list.
    fn values<'py>(
        &self,
        owner: &Bound<'py, PyAny>,
        convert: &Bound<'py, PyAny>,
        row: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyAny>> {
        let py = owner.py();
        if row.is_exact_instance_of::<PyDict>()
            && let Some(Settings { fields, .. }) = Settings::read(self, owner)?
            && let Some(values) = with_critical_section2(&fields, row, || unsafe {
                let names = field_items(&fields);
                if ffi::PyDict_Size(row.as_ptr()) as usize != names.len() {
                    return None;
                }
                let mut pos = 0;
                let mut key = ptr::null_mut();
                let mut value = ptr::null_mut();
                for &name in names {
                    if ffi::PyDict_Next(row.as_ptr(), &mut pos, &mut key, &mut value) == 0
                        || ffi::PyUnicode_CheckExact(key) == 0
                        || !same_name(key, name)
                        || !plain_value(value)
                    {
                        return None;
                    }
                }
                Some(Bound::from_owned_ptr_or_err(
                    py,
                    ffi::PyDict_Values(row.as_ptr()),
                ))
            })
        {
            return values;
        }
        convert.call1((row,))
    }
}

impl MinimalWriter {
    fn try_dict_text<'py>(
        &self,
        dispatch: &DictWriterDispatch,
        owner: &Bound<'py, PyAny>,
        row: &Bound<'py, PyAny>,
        buffer: Option<&mut Vec<u8>>,
    ) -> PyResult<Option<Bound<'py, PyAny>>> {
        if self.fallback_depth.load(Ordering::Relaxed) != 0 || !row.is_exact_instance_of::<PyDict>()
        {
            return Ok(None);
        }
        let encode = |b: &mut Vec<u8>| self.dict_record(dispatch, owner, row, b);
        match buffer {
            Some(buffer) => encode(buffer),
            None => super::with_record_buffer(encode),
        }
    }

    pub(super) fn write_dict_header(
        &self,
        dispatch: &DictWriterDispatch,
        owner: &Bound<'_, PyAny>,
        fallback: &Bound<'_, PyAny>,
    ) -> PyResult<Py<PyAny>> {
        if let Some(Settings { fields, .. }) = Settings::read(dispatch, owner)?
            && with_critical_section(&fields, || unsafe {
                field_items(&fields)
                    .iter()
                    .all(|&key| ffi::PyUnicode_CheckExact(key) != 0)
            })
        {
            // With exact text keys, dict(zip(names, names)) projects back to
            // names, including duplicates. No hashing or generator is needed.
            return self.write_record(&fields, None, &mut WideRecord::default(), &mut None);
        }
        Ok(fallback.call0()?.unbind())
    }

    fn dict_record<'py>(
        &self,
        dispatch: &DictWriterDispatch,
        owner: &Bound<'py, PyAny>,
        row: &Bound<'py, PyAny>,
        buffer: &mut Vec<u8>,
    ) -> PyResult<Option<Bound<'py, PyAny>>> {
        let py = owner.py();
        let Some(Settings {
            fields,
            action,
            restval,
        }) = Settings::read(dispatch, owner)?
        else {
            return Ok(None);
        };
        let raise_action = pyo3::intern!(py, "raise");
        buffer.clear();
        let encoded = with_critical_section2(&fields, row, || -> PyResult<bool> {
            // All borrowed keys and values stay under the owning locks. Only
            // exact strings are compared, so neither hash nor equality can run
            // Python code while the sequence's item array is borrowed.
            unsafe {
                let names = field_items(&fields);
                let row = row.as_ptr();
                let mut pos = 0;
                let mut key = ptr::null_mut();
                let mut value = ptr::null_mut();
                if ffi::PyDict_Size(row) as usize == names.len() {
                    // Matching insertion order proves there are no extras and
                    // supplies each value without a set or a dictionary lookup.
                    let mut ordered = true;
                    for (i, &name) in names.iter().enumerate() {
                        if ffi::PyDict_Next(row, &mut pos, &mut key, &mut value) == 0
                            || ffi::PyUnicode_CheckExact(key) == 0
                            || !same_name(key, name)
                        {
                            ordered = false;
                            break;
                        }
                        if i != 0 {
                            buffer.push(self.delimiter);
                        }
                        if !append_value(self, py, buffer, value, names.len() == 1)? {
                            return Ok(false);
                        }
                    }
                    if ordered {
                        return Ok(true);
                    }
                    buffer.clear();
                }

                // A dynamic key can run __eq__ even during dict.get(). Leave
                // that lookup and all later conversions to the stdlib generator.
                if names.iter().any(|&n| ffi::PyUnicode_CheckExact(n) == 0) {
                    return Ok(false);
                }
                let raise = ffi::PyUnicode_Compare(action.as_ptr(), raise_action.as_ptr()) == 0;
                if raise && (ffi::PyDict_Size(row) as usize > names.len() || names.len() > 64) {
                    // For wide reordered schemas, stdlib's set difference is linear.
                    return Ok(false);
                }
                pos = 0;
                while ffi::PyDict_Next(row, &mut pos, &mut key, &mut value) != 0 {
                    if ffi::PyUnicode_CheckExact(key) == 0
                        || (raise && !names.iter().any(|&name| same_name(key, name)))
                        // An ignored value can reenter the writer from __del__
                        // as the stdlib projection generator exhausts.
                        || !plain_value(value)
                    {
                        return Ok(false);
                    }
                }
                for (i, &name) in names.iter().enumerate() {
                    let mut value = ffi::PyDict_GetItemWithError(row, name);
                    if value.is_null() {
                        if !ffi::PyErr_Occurred().is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        value = restval.as_ptr();
                    }
                    if i != 0 {
                        buffer.push(self.delimiter);
                    }
                    if !append_value(self, py, buffer, value, names.len() == 1)? {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
        })?;
        if !encoded || (self.legacy_nul && memchr::memchr(0, buffer).is_some()) {
            return Ok(None);
        }
        if !self.lf {
            buffer.push(b'\r');
        }
        buffer.push(b'\n');
        let text = unsafe { crate::py_util::new_field_str(py, buffer, buffer.is_ascii())? };
        Ok(Some(unsafe { Bound::from_owned_ptr(py, text) }))
    }
}

// Caller owns the exact list/tuple and holds its critical section for the slice's lifetime.
unsafe fn field_items<'a>(seq: &'a Bound<'_, PyAny>) -> &'a [*mut ffi::PyObject] {
    unsafe {
        let count = ffi::PySequence_Fast_GET_SIZE(seq.as_ptr()) as usize;
        if count == 0 {
            &[]
        } else {
            std::slice::from_raw_parts(ffi::PySequence_Fast_ITEMS(seq.as_ptr()), count)
        }
    }
}

// The dictionary key is already known to be an exact string.
unsafe fn same_name(key: *mut ffi::PyObject, name: *mut ffi::PyObject) -> bool {
    key == name
        || unsafe { ffi::PyUnicode_CheckExact(name) != 0 && ffi::PyUnicode_Compare(key, name) == 0 }
}

unsafe fn plain_value(value: *mut ffi::PyObject) -> bool {
    unsafe {
        ffi::PyUnicode_CheckExact(value) != 0
            || value == ffi::Py_None()
            || ffi::PyLong_CheckExact(value) != 0
            || ffi::PyFloat_CheckExact(value) != 0
            || ffi::PyBool_Check(value) != 0
    }
}

// The field is borrowed under its owning dictionary's critical section.
unsafe fn append_value(
    writer: &MinimalWriter,
    py: Python<'_>,
    out: &mut Vec<u8>,
    value: *mut ffi::PyObject,
    single: bool,
) -> PyResult<bool> {
    unsafe {
        let bytes: &[u8] = if value == ffi::Py_None() && writer.quote_strings.is_none() {
            &[]
        } else if ffi::PyUnicode_CheckExact(value) == 0 {
            return Ok(false);
        } else {
            let mut size = 0;
            let ptr = ffi::PyUnicode_AsUTF8AndSize(value, &mut size);
            if ptr.is_null() {
                let err = PyErr::fetch(py);
                if err.is_instance_of::<pyo3::exceptions::PyUnicodeEncodeError>(py) {
                    return Ok(false);
                }
                return Err(err);
            }
            std::slice::from_raw_parts(ptr.cast(), size as usize)
        };
        match writer.quote_strings {
            None => append_field(out, bytes, writer.delimiter, single),
            Some(quoted) => {
                // Let _csv handle escapechar collisions and the exceptional
                // single empty field in QUOTE_NONE before emitting anything.
                if writer
                    .escapechar
                    .is_some_and(|escape| bytes.contains(&escape))
                {
                    return Ok(false);
                }
                if quoted {
                    super::write_quoted_bytes(out, bytes);
                } else if (single && bytes.is_empty())
                    || bytes
                        .iter()
                        .any(|&b| b == writer.delimiter || matches!(b, b'"' | b'\r' | b'\n'))
                {
                    return Ok(false);
                } else {
                    out.extend_from_slice(bytes);
                }
            }
        }
    }
    Ok(true)
}
