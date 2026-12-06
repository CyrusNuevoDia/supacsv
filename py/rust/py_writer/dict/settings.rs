use super::DictWriterDispatch;
use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::sync::critical_section::with_critical_section;
use pyo3::types::{PyDict, PyList, PyString, PyTuple};
use std::ptr;

pub(super) struct Settings<'py> {
    pub fields: Bound<'py, PyAny>,
    pub action: Bound<'py, PyAny>,
    pub writer: Option<Bound<'py, PyAny>>,
    pub restval: Bound<'py, PyAny>,
}

/// A custom attribute hook or data descriptor must run exactly where the
/// stdlib generator reads it. Only ordinary instance attributes can be read
/// together before serializing a record.
pub(super) fn attrs<'py>(
    dispatch: &DictWriterDispatch,
    owner: &Bound<'py, PyAny>,
    header: bool,
) -> PyResult<Option<Bound<'py, PyDict>>> {
    let py = owner.py();
    let class = owner.get_type_ptr();
    if class.cast() != dispatch.canonical.as_ptr() {
        return Ok(None);
    }
    // Materializing a managed instance dictionary can trigger GC. Check
    // the class and its descriptors after that allocation.
    let attrs = unsafe {
        Bound::<PyAny>::from_owned_ptr_or_err(
            py,
            ffi::PyObject_GenericGetDict(owner.as_ptr(), ptr::null_mut()),
        )?
    };
    let Ok(attrs) = attrs.cast_into_exact::<PyDict>() else {
        return Ok(None);
    };
    let class = owner.get_type_ptr();
    if class.cast() != dispatch.canonical.as_ptr() {
        return Ok(None);
    }
    let valid = || -> PyResult<bool> {
        if unsafe {
            (*class).tp_mro != dispatch.mro.as_ptr()
                || ffi::PyType_GetSlot(class, ffi::Py_tp_getattro)
                    != ffi::PyObject_GenericGetAttr as *const () as *mut _
        } {
            return Ok(false);
        }

        let keys = [
            pyo3::intern!(py, "fieldnames"),
            pyo3::intern!(py, "restval"),
            pyo3::intern!(py, "extrasaction"),
            pyo3::intern!(py, "writer"),
        ];
        for class in [class, dispatch.base.as_ptr().cast::<ffi::PyTypeObject>()] {
            let ns = unsafe { (*class).tp_dict };
            if ns.is_null() {
                return Ok(false);
            }
            for key in &keys {
                match unsafe { ffi::PyDict_Contains(ns, key.as_ptr()) } {
                    0 => (),
                    1 => return Ok(false),
                    _ => return Err(PyErr::fetch(py)),
                }
            }
        }
        // The canonical converter is a non-data descriptor and can only be
        // shadowed on the instance, which the per-record scan checks.
        let converter = pyo3::intern!(py, "_dict_to_list");
        unsafe {
            let own = (*class).tp_dict;
            let base = (*dispatch.base.as_ptr().cast::<ffi::PyTypeObject>()).tp_dict;
            if ffi::PyDict_Contains(own, converter.as_ptr()) != 0
                || ffi::PyDict_GetItemWithError(base, converter.as_ptr())
                    != dispatch.converter.function.as_ptr()
                || ffi::PyFunction_Check(dispatch.converter.function.as_ptr()) == 0
            {
                if let Some(err) = PyErr::take(py) {
                    return Err(err);
                }
                return Ok(false);
            }
        }
        Ok(true)
    };
    // Class invalidation also covers edits to the stdlib base. Instance
    // settings stay live and are fetched again before every record.
    if !crate::py_util::guard_type_version(
        class,
        dispatch.tag_minor,
        &dispatch.ordinary_tag,
        valid,
    )? {
        return Ok(None);
    }
    // The header shortcut inspects method overrides before hashing fieldnames.
    // A non-string instance key can run __eq__ during that inspection.
    if header
        && !with_critical_section(&attrs, || unsafe {
            let mut pos = 0;
            let mut key = ptr::null_mut();
            while ffi::PyDict_Next(attrs.as_ptr(), &mut pos, &mut key, ptr::null_mut()) != 0 {
                if ffi::PyUnicode_CheckExact(key) == 0 {
                    return false;
                }
            }
            true
        })
    {
        return Ok(None);
    }
    Ok(Some(attrs))
}

impl<'py> Settings<'py> {
    pub fn read<const CAPTURE_WRITER: bool>(
        dispatch: &DictWriterDispatch,
        owner: &Bound<'py, PyAny>,
    ) -> PyResult<Option<Self>> {
        let py = owner.py();
        let Some(attrs) = attrs(dispatch, owner, false)? else {
            return Ok(None);
        };
        if !dispatch.converter.unchanged() {
            return Ok(None);
        }
        let writer_name = pyo3::intern!(py, "writer").as_ptr();
        let fieldnames = pyo3::intern!(py, "fieldnames").as_ptr();
        let extrasaction = pyo3::intern!(py, "extrasaction").as_ptr();
        let rest = pyo3::intern!(py, "restval").as_ptr();
        Ok(with_critical_section(&attrs, || unsafe {
            let mut writer = ptr::null_mut();
            let mut fields = ptr::null_mut();
            let mut action = ptr::null_mut();
            let mut restval = ptr::null_mut();
            let mut key = ptr::null_mut();
            let mut value = ptr::null_mut();
            let mut pos = 0;
            // A replaced __dict__ can contain non-string keys with custom
            // equality. Only use pointer comparisons for ordinary names.
            while ffi::PyDict_Next(attrs.as_ptr(), &mut pos, &mut key, &mut value) != 0 {
                if key == fieldnames {
                    fields = value;
                } else if key == extrasaction {
                    action = value;
                } else if key == rest {
                    restval = value;
                } else if CAPTURE_WRITER && key == writer_name {
                    writer = value;
                } else if CAPTURE_WRITER || ffi::PyUnicode_CheckExact(key) == 0 {
                    return None;
                }
            }
            if fields.is_null()
                || action.is_null()
                || restval.is_null()
                || (CAPTURE_WRITER && writer.is_null())
            {
                return None;
            }
            let fields = Bound::from_borrowed_ptr(py, fields);
            let action = Bound::from_borrowed_ptr(py, action);
            if !(fields.is_exact_instance_of::<PyList>()
                || fields.is_exact_instance_of::<PyTuple>())
                || !action.is_exact_instance_of::<PyString>()
            {
                return None;
            }
            Some(Self {
                writer: CAPTURE_WRITER.then(|| Bound::from_borrowed_ptr(py, writer)),
                fields,
                action,
                restval: Bound::from_borrowed_ptr(py, restval),
            })
        }))
    }
}
