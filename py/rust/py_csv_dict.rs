use std::cell::OnceCell;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU32, Ordering};

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::sync::critical_section::with_critical_section;
use pyo3::types::{PyDict, PyInt, PyList, PyString, PyTuple, PyType};

use crate::py_csv_reader::CsvReader;
use crate::py_util::OwnedPyVec;

/// Shared by the Python method so ordinary DictReader instances keep the same
/// layout and argument handling as their standard-library base.
#[pyclass(frozen, name = "DictReaderMethods")]
pub(crate) struct DictReaderMethods {
    canonical_type: Py<PyType>,
    guard: Option<FieldnamesGuard>,
    tag_minor: u8,
    ordinary_tag: AtomicU32,
    fieldnames_tag: AtomicU32,
    stdlib_next: Py<PyAny>,
    finish_row: Py<PyAny>,
    fieldnames_descriptor: Py<PyAny>,
    getter_code: Option<(Py<PyAny>, Py<PyAny>)>,
}

#[derive(Clone, Copy)]
pub(crate) struct DictOwner<'a, 'py> {
    instance: &'a Bound<'py, PyAny>,
    methods: &'a DictReaderMethods,
    original: &'a Bound<'py, PyAny>,
    active: &'a OnceCell<Bound<'py, PyAny>>,
}

impl<'a, 'py> DictOwner<'a, 'py> {
    fn active_reader(self) -> PyResult<&'a Bound<'py, PyAny>> {
        if let Some(active) = self.active.get() {
            return Ok(active);
        }
        let active = self
            .instance
            .getattr(pyo3::intern!(self.instance.py(), "reader"))?;
        Ok(self.active.get_or_init(|| active))
    }
}

struct FieldnamesGuard {
    bases: Py<PyTuple>,
    own_dict: Py<PyDict>,
    base_dict: Py<PyDict>,
}

impl FieldnamesGuard {
    fn new(class: &Bound<'_, PyType>) -> PyResult<Option<Self>> {
        let py = class.py();
        let bases = class
            .getattr(pyo3::intern!(py, "__bases__"))?
            .cast_into::<PyTuple>()?;
        if bases.len() != 1 {
            return Ok(None);
        }
        let parent = bases.get_item(0)?.cast_into::<PyType>()?;
        let namespace = |ty: &Bound<'_, PyType>| {
            // Heap types expose their initialized namespace as a read-only slot.
            // Hold a strong reference and observe edits through the dictionary.
            let dict = unsafe { (*ty.as_type_ptr()).tp_dict };
            (!dict.is_null()).then(|| unsafe {
                Bound::<PyAny>::from_borrowed_ptr(py, dict)
                    .cast_into_unchecked::<PyDict>()
                    .unbind()
            })
        };
        let (Some(own_dict), Some(base_dict)) = (namespace(class), namespace(&parent)) else {
            return Ok(None);
        };
        Ok(Some(Self {
            bases: bases.unbind(),
            own_dict,
            base_dict,
        }))
    }
}

// CPython 3.10 can recycle tags after PyType_ClearCache. Versions outside
// the checked range, including all free-threaded builds, perform live checks.
#[inline]
fn type_tag(ty: *mut ffi::PyTypeObject, minor: u8) -> u32 {
    // Only classic CPython has a two-word base object header on these minors.
    // This also keeps the private constructor from enabling free-threaded builds.
    if !(12..=14).contains(&minor)
        || std::mem::size_of::<ffi::PyObject>() != 2 * std::mem::size_of::<usize>()
        || (minor == 12
            && unsafe { ffi::PyType_GetFlags(ty) } & ffi::Py_TPFLAGS_VALID_VERSION_TAG == 0)
    {
        return 0;
    }
    unsafe { (*ty).tp_version_tag }
}

#[inline]
fn guarded(
    ty: *mut ffi::PyTypeObject,
    minor: u8,
    cached: &AtomicU32,
    check: impl FnOnce() -> PyResult<bool>,
) -> PyResult<bool> {
    let before = type_tag(ty, minor);
    if before != 0 && cached.load(Ordering::Relaxed) == before {
        return Ok(true);
    }
    let valid = check()?;
    if valid && before != 0 {
        if type_tag(ty, minor) != before {
            return Ok(false);
        }
        cached.store(before, Ordering::Relaxed);
    }
    Ok(valid)
}

impl DictReaderMethods {
    fn has_class_attribute(&self, key: &Bound<'_, PyString>) -> PyResult<bool> {
        let Some(guard) = &self.guard else {
            return Ok(true);
        };
        Ok(guard.own_dict.bind(key.py()).contains(key)?
            || guard.base_dict.bind(key.py()).contains(key)?)
    }

    fn ordinary_state(&self, py: Python<'_>, ty: *mut ffi::PyTypeObject) -> PyResult<bool> {
        let Some(guard) = &self.guard else {
            return Ok(false);
        };
        if unsafe { ffi::PyType_GetSlot(ty, ffi::Py_tp_bases) } != guard.bases.as_ptr().cast() {
            return Ok(false);
        }
        for namespace in [&guard.own_dict, &guard.base_dict] {
            let attrs = namespace.bind(py);
            if attrs.contains(pyo3::intern!(py, "line_num"))?
                || attrs.contains(pyo3::intern!(py, "reader"))?
                || attrs.contains(pyo3::intern!(py, "_fieldnames"))?
            {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn uses_stdlib_fieldnames(&self, owner: &Bound<'_, PyAny>) -> PyResult<bool> {
        let Some(guard) = &self.guard else {
            return Ok(false);
        };
        let py = owner.py();
        let ty = unsafe { ffi::Py_TYPE(owner.as_ptr()) };
        // With one direct base, these two namespaces determine fieldnames as
        // long as the class still has its original bases tuple.
        if ty.cast() != self.canonical_type.as_ptr()
            || unsafe { ffi::PyType_GetSlot(ty, ffi::Py_tp_bases) } != guard.bases.as_ptr().cast()
        {
            return Ok(false);
        }
        let key = pyo3::intern!(py, "fieldnames");
        for namespace in [&guard.own_dict, &guard.base_dict] {
            let item = unsafe { ffi::PyDict_GetItemWithError(namespace.as_ptr(), key.as_ptr()) };
            if !item.is_null() {
                return Ok(item == self.fieldnames_descriptor.as_ptr());
            }
            if let Some(err) = PyErr::take(py) {
                return Err(err);
            }
        }
        Ok(false)
    }
}

#[pymethods]
impl DictReaderMethods {
    #[new]
    fn new(
        canonical_type: &Bound<'_, PyType>,
        stdlib_next: Py<PyAny>,
        finish_row: Py<PyAny>,
        fieldnames_descriptor: Py<PyAny>,
        tag_minor: u8,
    ) -> PyResult<Self> {
        let py = canonical_type.py();
        let descriptor = fieldnames_descriptor.bind(py);
        let getter_code = if unsafe { ffi::Py_TYPE(descriptor.as_ptr()) }
            == std::ptr::addr_of_mut!(ffi::PyProperty_Type)
        {
            let getter = descriptor.getattr(pyo3::intern!(py, "fget"))?;
            if unsafe { ffi::PyFunction_Check(getter.as_ptr()) } != 0
                && getter.getattr("__module__")?.eq("csv")?
                && getter
                    .getattr("__qualname__")?
                    .eq("DictReader.fieldnames")?
            {
                let code = unsafe {
                    Bound::<PyAny>::from_borrowed_ptr(py, ffi::PyFunction_GetCode(getter.as_ptr()))
                };
                Some((getter.unbind(), code.unbind()))
            } else {
                None
            }
        } else {
            None
        };
        Ok(Self {
            guard: FieldnamesGuard::new(canonical_type)?,
            tag_minor,
            ordinary_tag: AtomicU32::new(0),
            fieldnames_tag: AtomicU32::new(0),
            canonical_type: canonical_type.clone().unbind(),
            stdlib_next,
            finish_row,
            fieldnames_descriptor,
            getter_code,
        })
    }

    fn next(&self, owner: &Bound<'_, PyAny>) -> PyResult<Py<PyAny>> {
        let py = owner.py();
        let ty = unsafe { ffi::Py_TYPE(owner.as_ptr()) };
        if ty.cast() != self.canonical_type.as_ptr()
            || !guarded(ty, self.tag_minor, &self.ordinary_tag, || {
                if unsafe { ffi::PyType_GetSlot(ty, ffi::Py_tp_getattro) }
                    != ffi::PyObject_GenericGetAttr as *const () as *mut _
                    || unsafe { ffi::PyType_GetSlot(ty, ffi::Py_tp_setattro) }
                        != ffi::PyObject_GenericSetAttr as *const () as *mut _
                {
                    return Ok(false);
                }
                self.ordinary_state(py, ty)
            })?
        {
            return self.stdlib_next.call1(py, (owner,));
        }
        let line_attr = pyo3::intern!(py, "line_num");
        let line = owner.getattr(line_attr)?;
        // The first call and unusual user-assigned line numbers must run the
        // original property access and comparison in the same order as stdlib.
        if !line.is_exact_instance_of::<PyInt>() || !line.is_truthy()? {
            return self.stdlib_next.call1(py, (owner,));
        }
        let reader_attr = pyo3::intern!(py, "reader");
        let current = owner.getattr(reader_attr)?;
        let Ok(reader) = current.cast_exact::<CsvReader>() else {
            return self.stdlib_next.call1(py, (owner,));
        };
        let active = OnceCell::new();
        let cursor = DictOwner {
            instance: owner,
            methods: self,
            original: &current,
            active: &active,
        };
        let row = reader
            .get()
            .next_record(py, Some(cursor))?
            .ok_or_else(|| pyo3::exceptions::PyStopIteration::new_err(()))?;
        // Text decoders and GC callbacks may replace the public reader.
        let active = cursor.active_reader()?;
        if active.is(&current) {
            owner.setattr(line_attr, reader.get().line_num())?;
        } else {
            owner.setattr(line_attr, active.getattr(line_attr)?)?;
        }
        if row.bind(py).is_exact_instance_of::<PyDict>() {
            return Ok(row);
        }
        self.finish_row.call1(py, (owner, row))
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        if let Some(guard) = &self.guard {
            visit.call(&guard.bases)?;
            visit.call(&guard.own_dict)?;
            visit.call(&guard.base_dict)?;
        }
        visit.call(&self.canonical_type)?;
        visit.call(&self.stdlib_next)?;
        visit.call(&self.finish_row)?;
        if let Some((getter, code)) = &self.getter_code {
            visit.call(getter)?;
            visit.call(code)?;
        }
        visit.call(&self.fieldnames_descriptor)
    }
}

#[derive(Default)]
pub(crate) struct DictHeaderCache(OnceLock<DictHeader>);

struct DictHeader {
    skip_empty: bool,
    keys: Py<PyTuple>,
    template: Py<PyAny>,
}

impl DictHeader {
    fn matches(&self, names: &Bound<'_, PyAny>) -> bool {
        let keys = self.keys.bind(names.py()).as_any();
        names.is(keys)
            || with_critical_section(names, || unsafe { key_slice(names) == key_slice(keys) })
    }

    fn copy<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyAny>> {
        unsafe { Bound::from_owned_ptr_or_err(py, ffi::PyDict_Copy(self.template.as_ptr())) }
    }
}

// The caller holds a critical section for an exact list/tuple, or owns an
// immutable tuple. Do not retain a list's slice across calls into Python.
unsafe fn key_slice<'a>(names: &'a Bound<'_, PyAny>) -> &'a [*mut ffi::PyObject] {
    let n = unsafe { ffi::PySequence_Fast_GET_SIZE(names.as_ptr()) } as usize;
    if n == 0 {
        return &[];
    }
    unsafe { std::slice::from_raw_parts(ffi::PySequence_Fast_ITEMS(names.as_ptr()), n) }
}

impl DictHeaderCache {
    fn header<'a>(
        &'a self,
        py: Python<'_>,
        names: &Bound<'_, PyAny>,
        sample: &OwnedPyVec,
    ) -> PyResult<Option<&'a DictHeader>> {
        if self.0.get().is_none() {
            let keys = match names.cast_exact::<PyTuple>() {
                Ok(tuple) => tuple.clone(),
                Err(_) => unsafe {
                    Bound::<PyAny>::from_owned_ptr_or_err(py, ffi::PyList_AsTuple(names.as_ptr()))?
                        .cast_into_unchecked::<PyTuple>()
                },
            };
            let items = unsafe { key_slice(keys.as_any()) };
            if !items
                .iter()
                .all(|&key| unsafe { ffi::PyUnicode_CheckExact(key) != 0 })
            {
                return Ok(None);
            }
            let template = py.get_type::<PyDict>().call_method1(
                pyo3::intern!(py, "fromkeys"),
                (&keys, pyo3::intern!(py, "")),
            )?;
            // A dense sample selects the unconditional insertion loop. Later
            // empty values are still decoded and inserted by that loop.
            let skip_empty = template.len()? == items.len()
                && sample
                    .items
                    .iter()
                    .any(|&s| unsafe { ffi::PyUnicode_GET_LENGTH(s) } == 0);
            let _ = self.0.set(DictHeader {
                skip_empty,
                keys: keys.unbind(),
                template: template.unbind(),
            });
        }
        let header = self.0.get().unwrap();
        Ok(header.matches(names).then_some(header))
    }
}

fn ordinary_names<'py>(owner: DictOwner<'_, 'py>) -> PyResult<Option<Bound<'py, PyAny>>> {
    // A replacement cursor's line_num getter can change fieldnames. Return
    // the raw row so the public method reads that property before building it.
    let Some((getter, code)) = &owner.methods.getter_code else {
        return Ok(None);
    };
    let ty = unsafe { ffi::Py_TYPE(owner.instance.as_ptr()) };
    if !owner.active_reader()?.is(owner.original)
        || unsafe { ffi::PyFunction_GetCode(getter.as_ptr()) } != code.as_ptr()
        || unsafe { ffi::Py_TYPE(owner.instance.as_ptr()) } != ty
        || ty.cast() != owner.methods.canonical_type.as_ptr()
        || !guarded(
            ty,
            owner.methods.tag_minor,
            &owner.methods.fieldnames_tag,
            || owner.methods.uses_stdlib_fieldnames(owner.instance),
        )?
    {
        return Ok(None);
    }
    let Ok(names) = owner
        .instance
        .getattr(pyo3::intern!(owner.instance.py(), "_fieldnames"))
    else {
        return Ok(None);
    };
    if !names.is_exact_instance_of::<PyList>() && !names.is_exact_instance_of::<PyTuple>() {
        return Ok(None);
    }
    Ok(Some(names))
}

pub(crate) struct RegularDictRow<'cache, 'py> {
    pub(crate) skip_empty: bool,
    dict: Bound<'py, PyAny>,
    keys: &'cache [*mut ffi::PyObject],
}

impl<'cache, 'py: 'cache> RegularDictRow<'cache, 'py> {
    pub(crate) fn new(
        py: Python<'py>,
        owner: DictOwner<'_, 'py>,
        cache: &'cache DictHeaderCache,
        count: usize,
    ) -> PyResult<Option<Self>> {
        let Some(header) = cache.0.get() else {
            return Ok(None);
        };
        let keys = unsafe { key_slice(header.keys.bind(py).as_any()) };
        if keys.len() != count {
            return Ok(None);
        }
        // The source is consumed and this allocation may run a GC callback.
        // Validate the live names afterwards, before inserting the first field.
        let dict = header.copy(py)?;
        let Some(names) = ordinary_names(owner)? else {
            return Ok(None);
        };
        Ok(header.matches(&names).then_some(Self {
            dict,
            keys,
            skip_empty: header.skip_empty,
        }))
    }

    #[inline]
    pub(crate) unsafe fn set_owned(&self, i: usize, value: *mut ffi::PyObject) -> PyResult<()> {
        let rc = unsafe { ffi::PyDict_SetItem(self.dict.as_ptr(), self.keys[i], value) };
        unsafe { ffi::Py_DECREF(value) };
        if rc < 0 {
            Err(PyErr::fetch(self.dict.py()))
        } else {
            Ok(())
        }
    }

    pub(crate) fn finish(self) -> Py<PyAny> {
        self.dict.unbind()
    }
}

/// Return None to let Python perform stdlib's dynamic attribute and key lookups.
/// On success the dict owns the values and the scratch vector is ready for reuse.
pub(crate) fn map_fields(
    py: Python<'_>,
    owner: DictOwner<'_, '_>,
    values: &mut OwnedPyVec,
    cache: &DictHeaderCache,
) -> PyResult<Option<Py<PyAny>>> {
    if values.items.is_empty() {
        return Ok(None);
    }
    let Some(names) = ordinary_names(owner)? else {
        return Ok(None);
    };
    let Some(header) = cache.header(py, &names, values)? else {
        return Ok(None);
    };
    let keys = unsafe { key_slice(header.keys.bind(py).as_any()) };
    let n = keys.len();
    let dict = header.copy(py)?;
    let missing = if n > values.items.len() {
        let attr = pyo3::intern!(py, "restval");
        if owner.methods.has_class_attribute(attr)? {
            return Ok(None);
        }
        let Ok(value) = owner.instance.getattr(attr) else {
            return Ok(None);
        };
        Some(value)
    } else {
        None
    };
    for (i, &key) in keys.iter().enumerate() {
        let value = match values.items.get(i) {
            Some(&ptr) => ptr,
            None => missing.as_ref().unwrap().as_ptr(),
        };
        if unsafe { ffi::PyDict_SetItem(dict.as_ptr(), key, value) } < 0 {
            return Err(PyErr::fetch(py));
        }
    }
    if n < values.items.len() {
        let attr = pyo3::intern!(py, "restkey");
        if owner.methods.has_class_attribute(attr)? {
            return Ok(None);
        }
        let Ok(key) = owner.instance.getattr(attr) else {
            return Ok(None);
        };
        if !key.is_none() && !key.is_exact_instance_of::<PyString>() {
            return Ok(None);
        }
        let tail = &values.items[n..];
        let list =
            unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, ffi::PyList_New(tail.len() as _))? };
        for (index, &ptr) in tail.iter().enumerate() {
            unsafe { ffi::PyList_SET_ITEM(list.as_ptr(), index as _, ffi::Py_NewRef(ptr)) };
        }
        dict.set_item(key, list)?;
    }
    for value in values.items.drain(..) {
        unsafe { ffi::Py_DECREF(value) };
    }
    Ok(Some(dict.unbind()))
}
