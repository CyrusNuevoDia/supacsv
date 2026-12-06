// Ordinary disk buffers permit Python-level read/read1/readinto replacements.
// On a change between records, hand the *same* source iterator to the stdlib
// reader that validated the dialect. It then owns all nested-reader semantics.

use std::sync::OnceLock;

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::sync::critical_section::with_critical_section;
use pyo3::types::{PyDict, PyIterator};

pub(super) type FileGuard = (Py<PyIterator>, Py<PyAny>, Py<PyAny>, Option<Py<PyAny>>);

pub(super) struct FileHooks {
    reader: Py<PyIterator>,
    buffer: Py<PyAny>,
    raw: Py<PyAny>,
    name_key: Option<Py<PyAny>>,
    pub(super) offset: OnceLock<usize>,
}

impl FileHooks {
    pub(super) fn new((reader, buffer, raw, name_key): FileGuard) -> Self {
        Self {
            reader,
            buffer,
            raw,
            name_key,
            offset: OnceLock::new(),
        }
    }

    pub(super) fn changed(&self, py: Python<'_>) -> PyResult<bool> {
        fn ordinary(
            py: Python<'_>,
            obj: &Py<PyAny>,
            allowed: Option<&Py<PyAny>>,
        ) -> PyResult<bool> {
            // Fetch the live instance dictionary: assigning __dict__ may
            // replace its identity, even when its size remains constant.
            let attrs = unsafe {
                Bound::<PyAny>::from_owned_ptr_or_err(
                    py,
                    ffi::PyObject_GenericGetDict(obj.as_ptr(), std::ptr::null_mut()),
                )?
            };
            let Ok(attrs) = attrs.cast_exact::<PyDict>() else {
                return Ok(false);
            };
            Ok(with_critical_section(attrs, || match attrs.len() {
                0 => true,
                1 if allowed.is_some() => unsafe {
                    let mut pos = 0;
                    let mut key = std::ptr::null_mut();
                    ffi::PyDict_Next(attrs.as_ptr(), &mut pos, &mut key, std::ptr::null_mut()) != 0
                        && allowed.is_some_and(|name| name.as_ptr() == key)
                },
                _ => false,
            }))
        }
        Ok(
            (!self.buffer.is(&self.raw) && !ordinary(py, &self.buffer, None)?)
                || !ordinary(py, &self.raw, self.name_key.as_ref())?,
        )
    }

    pub(super) fn line_num(&self, py: Python<'_>, offset: usize) -> PyResult<usize> {
        Ok(offset
            + self
                .reader
                .getattr(py, pyo3::intern!(py, "line_num"))?
                .extract::<usize>(py)?)
    }

    pub(super) fn next(&self, py: Python<'_>) -> PyResult<Option<Py<PyAny>>> {
        self.reader
            .bind(py)
            .into_iter()
            .next()
            .transpose()
            .map(|v| v.map(Bound::unbind))
    }

    pub(super) fn traverse(&self, visit: &PyVisit<'_>) -> Result<(), PyTraverseError> {
        visit.call(&self.reader)?;
        visit.call(&self.buffer)?;
        visit.call(&self.raw)?;
        if let Some(name) = &self.name_key {
            visit.call(name)?;
        }
        Ok(())
    }
}
