pub(crate) mod dense;
mod settings;

use super::{MinimalWriter, WideRecord, append_field};
use crate::py_util::dict_get_item_known_hash;
use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::sync::critical_section::{with_critical_section, with_critical_section2};
use pyo3::types::PyDict;
use settings::Settings;
use std::ptr;
use std::sync::atomic::{AtomicU32, Ordering};

#[cfg(not(windows))]
unsafe extern "C" {
    fn PyMethod_Function(method: *mut ffi::PyObject) -> *mut ffi::PyObject;
    fn PyMethod_Self(method: *mut ffi::PyObject) -> *mut ffi::PyObject;
}

#[inline]
fn is_bound_method_for(
    py: Python<'_>,
    method: &Bound<'_, PyAny>,
    expected_func: *mut ffi::PyObject,
    expected_self: *mut ffi::PyObject,
) -> bool {
    #[cfg(not(windows))]
    {
        let _ = py;
        unsafe {
            PyMethod_Function(method.as_ptr()) == expected_func
                && PyMethod_Self(method.as_ptr()) == expected_self
        }
    }
    #[cfg(windows)]
    {
        method
            .getattr(pyo3::intern!(py, "__func__"))
            .is_ok_and(|f| f.as_ptr() == expected_func)
            && method
                .getattr(pyo3::intern!(py, "__self__"))
                .is_ok_and(|s| s.as_ptr() == expected_self)
    }
}

// A bound method's function identity survives assignments to __code__.
struct MethodBody {
    function: Py<PyAny>,
    code: Option<Py<PyAny>>,
}

impl MethodBody {
    fn new(py: Python<'_>, function: Py<PyAny>) -> Self {
        let code = unsafe {
            (ffi::PyFunction_Check(function.as_ptr()) != 0).then(|| {
                Bound::from_borrowed_ptr(py, ffi::PyFunction_GetCode(function.as_ptr())).unbind()
            })
        };
        Self { function, code }
    }

    fn unchanged(&self) -> bool {
        self.code.as_ref().is_some_and(|code| unsafe {
            ffi::PyFunction_GetCode(self.function.as_ptr()) == code.as_ptr()
        })
    }

    fn traverse(&self, visit: &PyVisit<'_>) -> Result<(), PyTraverseError> {
        visit.call(&self.function)?;
        if let Some(code) = &self.code {
            visit.call(code)?;
        }
        Ok(())
    }
}

#[pyclass(frozen)]
pub(crate) struct DictWriterDispatch {
    canonical: Py<PyAny>,
    base: Py<PyAny>,
    mro: Py<PyAny>,
    converter: MethodBody,
    header_writerow: MethodBody,
    method_type: Py<PyAny>,
    csv_writer: Py<PyAny>,
    tag_minor: u8,
    ordinary_tag: AtomicU32,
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
        let header_writerow = MethodBody::new(py, canonical.getattr(py, "writerow")?);
        Ok(Self {
            canonical,
            base,
            mro,
            converter: MethodBody::new(py, converter),
            header_writerow,
            method_type,
            csv_writer,
            tag_minor: py.version_info().minor,
            ordinary_tag: AtomicU32::new(0),
        })
    }

    fn writerow<'py>(
        &self,
        owner: &Bound<'py, PyAny>,
        rowdict: Bound<'py, PyAny>,
    ) -> PyResult<Py<PyAny>> {
        let py = owner.py();
        if rowdict.is_exact_instance_of::<PyDict>()
            && let Some(settings) = Settings::read::<true>(self, owner)?
            && let Some(writer) = &settings.writer
            && let Ok(native) = writer.cast_exact::<MinimalWriter>()
            && native.get().fallback_depth.load(Ordering::Relaxed) == 0
            && let Some(text) =
                super::with_record_buffer(|b| native.get().encode_dict(&settings, &rowdict, b))?
        {
            return native.get().write.call1(py, (text,));
        }
        let writer = owner.getattr(pyo3::intern!(py, "writer"))?;
        let native = writer.cast_exact::<MinimalWriter>().ok();
        let standard = writer.get_type_ptr().cast() == self.csv_writer.as_ptr();
        if owner.get_type_ptr().cast() == self.canonical.as_ptr() && (native.is_some() || standard)
        {
            // Bind through the instance. A descriptor may do arbitrary work
            // when bound, including returning a method on a different owner.
            let convert = owner.getattr(pyo3::intern!(py, "_dict_to_list"))?;
            let regular = convert.get_type_ptr().cast() == self.method_type.as_ptr()
                && is_bound_method_for(
                    py,
                    &convert,
                    self.converter.function.as_ptr(),
                    owner.as_ptr(),
                );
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
        let mut items = super::Rows::new(rows)?;
        let mut chunk = Vec::new();
        let mut target = if items.is_indexed() && writer.fallback_depth.load(Ordering::Relaxed) == 0
        {
            super::stringio::Target::new(py, writer)
                .filter(|_| chunk.try_reserve_exact(32 * 1024 + 2048).is_ok())
        } else {
            None
        };
        // Pin the first row before materializing the owner's instance dict.
        // A GC finalizer can replace or remove it while settings are read.
        let mut first = None;
        if let Some(sink) = target.as_mut()
            && rows.len()? >= super::bulk::MIN_ROWS
        {
            first = items.next().transpose()?;
            if first
                .as_ref()
                .is_some_and(|row| row.is_exact_instance_of::<PyDict>())
                && let Some(settings) = Settings::read::<false>(self, owner)?
                && sink.refresh_decoder()
                && rows.len()? != 0
                && unsafe { *ffi::PySequence_Fast_ITEMS(rows.as_ptr()) }
                    == first.as_ref().unwrap().as_ptr()
            {
                let consumed =
                    super::bulk::prefix(rows, Some(&settings.fields), writer.delimiter, sink)?;
                if consumed != 0 {
                    first = None;
                    items.advance(consumed - 1);
                }
            }
        }
        let mut fields = None;
        let mut misses = 0;
        for row in first.map(Ok).into_iter().chain(items) {
            let row = row?;
            if let Some(sink) = target.as_mut() {
                if fields.is_none() && row.is_exact_instance_of::<PyDict>() {
                    // Reading settings may materialize an instance dictionary.
                    // Reacquire them only after all pending writes are visible.
                    debug_assert!(chunk.is_empty());
                    fields = Settings::read::<false>(self, owner)?
                        .filter(|_| sink.refresh_decoder())
                        .map(|s| s.fields);
                }
                if let Some(ref schema) = fields
                    && row.is_exact_instance_of::<PyDict>()
                    && writer.append_dict_chunk(schema, &row, &mut chunk)
                {
                    misses = 0;
                    if chunk.len() >= 32 * 1024 {
                        sink.flush(py, &mut chunk)?;
                        fields = None;
                    }
                    continue;
                }
                sink.flush(py, &mut chunk)?;
                fields = None;
                misses += 1;
                if misses >= 8 {
                    target = None;
                }
            }
            if let Some(text) = writer.try_dict_text(self, owner, &row, &mut buffer)? {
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
        if let Some(sink) = target.as_mut() {
            sink.flush(py, &mut chunk)?;
        }
        Ok(())
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        visit.call(&self.canonical)?;
        visit.call(&self.base)?;
        visit.call(&self.mro)?;
        self.converter.traverse(&visit)?;
        self.header_writerow.traverse(&visit)?;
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
            && let Some(Settings { fields, .. }) = Settings::read::<false>(self, owner)?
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
        buffer: &mut Vec<u8>,
    ) -> PyResult<Option<Bound<'py, PyAny>>> {
        if self.fallback_depth.load(Ordering::Relaxed) != 0 || !row.is_exact_instance_of::<PyDict>()
        {
            return Ok(None);
        }
        let Some(settings) = Settings::read::<false>(dispatch, owner)? else {
            return Ok(None);
        };
        self.encode_dict(&settings, row, buffer)
    }

    pub(super) fn write_dict_header(
        &self,
        dispatch: &DictWriterDispatch,
        owner: &Bound<'_, PyAny>,
        fallback: &Bound<'_, PyAny>,
    ) -> PyResult<Py<PyAny>> {
        if let Some(Settings { fields, .. }) = Settings::read::<false>(dispatch, owner)?
            && dispatch.header_writerow.unchanged()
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

    fn append_dict_chunk(
        &self,
        fields: &Bound<'_, PyAny>,
        row: &Bound<'_, PyAny>,
        chunk: &mut Vec<u8>,
    ) -> bool {
        unsafe {
            let names = field_items(fields);
            if let Some(values) = dense::values(row.as_ptr(), names) {
                return super::ascii::append_batch(chunk, self.delimiter, values);
            }
            if ffi::PyDict_Size(row.as_ptr()) as usize != names.len() {
                return false;
            }
            let mut pos = 0;
            let values = names.iter().map(|&name| {
                let mut key = ptr::null_mut();
                let mut value = ptr::null_mut();
                if ffi::PyDict_Next(row.as_ptr(), &mut pos, &mut key, &mut value) != 0
                    && key == name
                    && ffi::PyUnicode_CheckExact(key) != 0
                {
                    value
                } else {
                    ptr::null_mut()
                }
            });
            super::ascii::append_batch(chunk, self.delimiter, values)
        }
    }

    fn ordered_ascii<'py>(
        &self,
        fields: &Bound<'py, PyAny>,
        row: &Bound<'py, PyAny>,
    ) -> PyResult<Option<Bound<'py, PyAny>>> {
        let py = row.py();
        with_critical_section2(fields, row, || unsafe {
            let names = field_items(fields);
            if names.len() < 2 || ffi::PyDict_Size(row.as_ptr()) as usize != names.len() {
                return Ok(None);
            }
            let mut record = super::ascii::Record::new();
            let mut push = |name, key, value| -> PyResult<bool> {
                if !same_name(key, name) || ffi::PyUnicode_CheckExact(value) == 0 {
                    return Ok(false);
                }
                if ffi::PyUnicode_READY(value) != 0 {
                    return Err(PyErr::fetch(py));
                }
                let Some(bytes) = super::compact_ascii_bytes(value, self.ascii_flags) else {
                    return Ok(false);
                };
                Ok(record.push(bytes, self.delimiter))
            };
            if dense::supported(py)
                && let Some(entries) = dense::entries(row.as_ptr(), names.len())
            {
                for (&name, entry) in names.iter().zip(entries) {
                    if !push(name, entry.key, entry.value)? {
                        if ffi::PyUnicode_CheckExact(entry.value) == 0 && self.ascii_flags {
                            return self.ordered_scalars(py, names, entries);
                        }
                        return Ok(None);
                    }
                }
            } else {
                let mut pos = 0;
                let mut key = ptr::null_mut();
                let mut value = ptr::null_mut();
                for &name in names {
                    if ffi::PyDict_Next(row.as_ptr(), &mut pos, &mut key, &mut value) == 0
                        || ffi::PyUnicode_CheckExact(key) == 0
                        || !push(name, key, value)?
                    {
                        return Ok(None);
                    }
                }
            }
            record.finish(py, self.legacy_nul)
        })
    }

    // Only a classic-GIL interpreter enters this path, with the dense
    // dictionary and its fieldnames pinned under the caller's critical section.
    #[inline(never)]
    unsafe fn ordered_scalars<'py>(
        &self,
        py: Python<'py>,
        names: &[*mut ffi::PyObject],
        entries: &[dense::Entry],
    ) -> PyResult<Option<Bound<'py, PyAny>>> {
        unsafe {
            // Check every key before formatting any floats: extras take
            // precedence over value conversion failures in stdlib.
            if !names
                .iter()
                .zip(entries)
                .all(|(&name, entry)| entry.key == name && plain_value(entry.value))
            {
                return Ok(None);
            }
            let mut record = super::ascii::Record::new();
            for entry in entries {
                let value = entry.value;
                let written = if ffi::PyUnicode_CheckExact(value) != 0 {
                    super::compact_ascii_bytes(value, true)
                        .is_some_and(|bytes| record.push(bytes, self.delimiter))
                } else {
                    super::with_scalar_bytes(py, value, &mut None, |bytes| {
                        record.push(bytes, self.delimiter)
                    })?
                };
                if !written {
                    return Ok(None);
                }
            }
            record.finish(py, self.legacy_nul)
        }
    }

    fn encode_dict<'py>(
        &self,
        settings: &Settings<'py>,
        row: &Bound<'py, PyAny>,
        buffer: &mut Vec<u8>,
    ) -> PyResult<Option<Bound<'py, PyAny>>> {
        let py = row.py();
        let Settings {
            fields,
            action,
            restval,
            ..
        } = settings;
        if self.quote_strings.is_none()
            && self.delimiter.is_ascii()
            && !self.lf
            && let Some(text) = self.ordered_ascii(fields, row)?
        {
            return Ok(Some(text));
        }
        let raise_action = pyo3::intern!(py, "raise");
        buffer.clear();
        let mut ascii = self.delimiter.is_ascii();
        let encoded = with_critical_section2(fields, row, || -> PyResult<bool> {
            // All borrowed keys and values stay under the owning locks. Only
            // exact strings are compared, so neither hash nor equality can run
            // Python code while the sequence's item array is borrowed.
            unsafe {
                let names = field_items(fields);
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
                        if !append_value(self, py, buffer, value, names.len() == 1, &mut ascii)? {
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
                        // An ignored value can reenter the writer from __del__
                        // as the stdlib projection generator exhausts.
                        || !plain_value(value)
                    {
                        return Ok(false);
                    }
                }
                let mut found = 0;
                let mut seen = [0u64; 4];
                for (i, &name) in names.iter().enumerate() {
                    let hash = ffi::PyObject_Hash(name);
                    let mut value = dict_get_item_known_hash(row, name, hash);
                    if value.is_null() {
                        if !ffi::PyErr_Occurred().is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        value = restval.as_ptr();
                    } else if raise {
                        // Only a repeated bucket can represent a repeated fieldname.
                        // Confirm equality in that case to keep the count exact.
                        let bits = &mut seen[(hash as usize >> 6) & 3];
                        let bit = 1u64 << (hash as usize & 63);
                        if *bits & bit == 0
                            || !names[..i].iter().any(|&prior| same_name(prior, name))
                        {
                            found += 1;
                        }
                        *bits |= bit;
                    }
                    if i != 0 {
                        buffer.push(self.delimiter);
                    }
                    if !append_value(self, py, buffer, value, names.len() == 1, &mut ascii)? {
                        return Ok(false);
                    }
                }
                Ok(!raise || found == ffi::PyDict_Size(row))
            }
        })?;
        if !encoded || (self.legacy_nul && memchr::memchr(0, buffer).is_some()) {
            return Ok(None);
        }
        if !self.lf {
            buffer.push(b'\r');
        }
        buffer.push(b'\n');
        let text = unsafe { crate::py_util::new_field_str(py, buffer, ascii)? };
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
    ascii: &mut bool,
) -> PyResult<bool> {
    unsafe {
        let bytes: &[u8] = if value == ffi::Py_None() && writer.quote_strings.is_none() {
            &[]
        } else if ffi::PyUnicode_CheckExact(value) == 0 {
            return Ok(false);
        } else if ffi::PyUnicode_READY(value) != 0 {
            return Err(PyErr::fetch(py));
        } else if let Some(bytes) = super::compact_ascii_bytes(value, writer.ascii_flags) {
            bytes
        } else {
            *ascii = false;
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
