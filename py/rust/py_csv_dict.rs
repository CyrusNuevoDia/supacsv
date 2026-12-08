use std::cell::OnceCell;
use std::sync::OnceLock;
use std::sync::atomic::AtomicU32;

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::sync::critical_section::with_critical_section;
use pyo3::types::{PyDict, PyInt, PyList, PyString, PyTuple, PyType};

use crate::py_csv_reader::CsvReader;
use crate::py_util::OwnedPyVec;

unsafe extern "C" {
    fn _PyDict_NewPresized(minused: ffi::Py_ssize_t) -> *mut ffi::PyObject;
    fn _PyDict_SetItem_KnownHash(
        dict: *mut ffi::PyObject,
        key: *mut ffi::PyObject,
        value: *mut ffi::PyObject,
        hash: ffi::Py_hash_t,
    ) -> std::ffi::c_int;
}

/// Shared by the Python method so ordinary DictReader instances keep the same
/// layout and argument handling as their standard-library base.
#[pyclass(frozen, name = "DictReaderMethods")]
pub(crate) struct DictReaderMethods {
    canonical_type: Py<PyType>,
    guard: Option<FieldnamesGuard>,
    tag_minor: u8,
    fieldnames_tag: AtomicU32,
    read_row: Py<PyAny>,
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

impl DictReaderMethods {
    fn ordinary_attrs<'py>(
        &self,
        owner: &Bound<'py, PyAny>,
    ) -> PyResult<Option<Bound<'py, PyDict>>> {
        let py = owner.py();
        if owner.get_type_ptr().cast() != self.canonical_type.as_ptr() {
            return Ok(None);
        }
        let attrs = unsafe {
            Bound::<PyAny>::from_owned_ptr_or_err(
                py,
                ffi::PyObject_GenericGetDict(owner.as_ptr(), std::ptr::null_mut()),
            )?
        };
        let Ok(attrs) = attrs.cast_into_exact::<PyDict>() else {
            return Ok(None);
        };
        // Materializing an instance dictionary may invoke a GC callback.
        let ty = owner.get_type_ptr();
        if ty.cast() != self.canonical_type.as_ptr()
            || !crate::py_util::guard_type_version(
                ty,
                self.tag_minor,
                &self.fieldnames_tag,
                || {
                    Ok(unsafe { ffi::PyType_GetSlot(ty, ffi::Py_tp_getattro) }
                        == ffi::PyObject_GenericGetAttr as *const () as *mut _
                        && unsafe { ffi::PyType_GetSlot(ty, ffi::Py_tp_setattro) }
                            == ffi::PyObject_GenericSetAttr as *const () as *mut _
                        && self.ordinary_state(py, ty)?
                        && self.uses_stdlib_fieldnames(owner)?)
                },
            )?
        {
            return Ok(None);
        }
        // A split-table dictionary has only exact Unicode keys. A replacement
        // dictionary can contain keys whose equality changes the reader's state.
        // On 32-bit targets (e.g. wasm32/Pyodide), avoid PyDictObject layout
        // assumptions and verify exact str keys via the public PyDict_Next API.
        #[cfg(target_pointer_width = "64")]
        let split = with_critical_section(&attrs, || unsafe {
            !(*attrs.as_ptr().cast::<ffi::PyDictObject>())
                .ma_values
                .is_null()
        });
        #[cfg(not(target_pointer_width = "64"))]
        let split = with_critical_section(&attrs, || unsafe {
            let mut pos: ffi::Py_ssize_t = 0;
            let mut key: *mut ffi::PyObject = std::ptr::null_mut();
            let mut val: *mut ffi::PyObject = std::ptr::null_mut();
            let mut all_exact_str = true;
            while ffi::PyDict_Next(attrs.as_ptr(), &mut pos, &mut key, &mut val) != 0 {
                if ffi::PyUnicode_CheckExact(key) == 0 {
                    all_exact_str = false;
                    break;
                }
            }
            all_exact_str
        });
        Ok(split.then_some(attrs))
    }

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
        read_row: Py<PyAny>,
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
            let csv_globals = py.import("csv")?.dict();
            if unsafe { ffi::PyFunction_Check(getter.as_ptr()) } != 0
                && unsafe { ffi::PyFunction_GetGlobals(getter.as_ptr()) } == csv_globals.as_ptr()
                && unsafe { ffi::PyFunction_Check(stdlib_next.as_ptr()) } != 0
                && getter.getattr("__module__")?.eq("csv")?
                && getter
                    .getattr("__qualname__")?
                    .eq("DictReader.fieldnames")?
            {
                let code = unsafe {
                    Bound::<PyAny>::from_borrowed_ptr(py, ffi::PyFunction_GetCode(getter.as_ptr()))
                };
                // functools.wraps copies the function metadata, and assigning
                // __code__ can replace the implementation before our import.
                let next_code = unsafe {
                    Bound::<PyAny>::from_borrowed_ptr(
                        py,
                        ffi::PyFunction_GetCode(stdlib_next.as_ptr()),
                    )
                };
                (code.getattr("co_name")?.eq("fieldnames")?
                    && code
                        .getattr("co_filename")?
                        .eq(next_code.getattr("co_filename")?)?)
                .then(|| (getter.unbind(), code.unbind()))
            } else {
                None
            }
        } else {
            None
        };
        Ok(Self {
            guard: FieldnamesGuard::new(canonical_type)?,
            tag_minor,
            fieldnames_tag: AtomicU32::new(0),
            canonical_type: canonical_type.clone().unbind(),
            read_row,
            finish_row,
            fieldnames_descriptor,
            getter_code,
        })
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        if let Some(guard) = &self.guard {
            visit.call(&guard.bases)?;
            visit.call(&guard.own_dict)?;
            visit.call(&guard.base_dict)?;
        }
        visit.call(&self.canonical_type)?;
        visit.call(&self.read_row)?;
        visit.call(&self.finish_row)?;
        if let Some((getter, code)) = &self.getter_code {
            visit.call(getter)?;
            visit.call(code)?;
        }
        visit.call(&self.fieldnames_descriptor)
    }

    #[getter(next)]
    fn bound_next<'py>(slf: &Bound<'py, Self>) -> PyResult<Bound<'py, PyAny>> {
        // CPython keeps this definition by pointer for the bound function's lifetime.
        static mut NEXT: ffi::PyMethodDef = ffi::PyMethodDef {
            ml_name: c"next".as_ptr(),
            ml_meth: ffi::PyMethodDefPointer {
                PyCFunction: pyo3::get_trampoline_function!(binaryfunc, next_one),
            },
            ml_flags: ffi::METH_O,
            ml_doc: std::ptr::null(),
        };
        unsafe {
            Bound::from_owned_ptr_or_err(
                slf.py(),
                ffi::PyCFunction_NewEx(&raw mut NEXT, slf.as_ptr(), std::ptr::null_mut()),
            )
        }
    }
}

// The public Python __next__ method supplies exactly one positional argument.
// METH_O skips general argument parsing; PyO3's trampoline retains its usual
// panic and Python exception handling.
unsafe fn next_one(
    py: Python<'_>,
    methods: *mut ffi::PyObject,
    owner: *mut ffi::PyObject,
) -> PyResult<*mut ffi::PyObject> {
    let methods =
        unsafe { Borrowed::<PyAny>::from_ptr(py, methods).cast_unchecked::<DictReaderMethods>() };
    let owner = unsafe { Borrowed::<PyAny>::from_ptr(py, owner) };
    methods.get().next_row(&owner).map(Py::into_ptr)
}

impl DictReaderMethods {
    fn next_row(&self, owner: &Bound<'_, PyAny>) -> PyResult<Py<PyAny>> {
        let py = owner.py();
        let line_attr = pyo3::intern!(py, "line_num");
        let current = owner.getattr(pyo3::intern!(py, "reader"))?;
        let Ok(reader) = current.cast_exact::<CsvReader>() else {
            return self.next_fallback_row(py, owner, &current, line_attr);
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

    fn next_fallback_row(
        &self,
        py: Python<'_>,
        owner: &Bound<'_, PyAny>,
        current: &Bound<'_, PyAny>,
        line_attr: &Bound<'_, PyString>,
    ) -> PyResult<Py<PyAny>> {
        if unsafe { ffi::PyIter_Check(current.as_ptr()) } == 0 {
            return self.read_row.call1(py, (owner, current));
        }
        let next_ptr = unsafe { ffi::PyIter_Next(current.as_ptr()) };
        if next_ptr.is_null() {
            if !unsafe { ffi::PyErr_Occurred() }.is_null() {
                return Err(PyErr::fetch(py));
            }
            return Err(pyo3::exceptions::PyStopIteration::new_err(()));
        }
        let row = unsafe { Bound::<PyAny>::from_owned_ptr(py, next_ptr) };
        let active = OnceCell::new();
        let cursor = DictOwner {
            instance: owner,
            methods: self,
            original: current,
            active: &active,
        };
        let names_opt = ordinary_names(cursor)?;
        let active_reader = cursor.active_reader()?;
        owner.setattr(line_attr, active_reader.getattr(line_attr)?)?;

        if let Some(names) = names_opt
            && let Ok(row_list) = row.cast_exact::<PyList>()
        {
            let row_len = row_list.len();
            if row_len > 0
                && unsafe { ffi::PySequence_Fast_GET_SIZE(names.as_ptr()) } as usize == row_len
            {
                let dict_ptr = unsafe { _PyDict_NewPresized(row_len as ffi::Py_ssize_t) };
                if dict_ptr.is_null() {
                    return Err(PyErr::fetch(py));
                }
                let dict = unsafe { Bound::<PyAny>::from_owned_ptr(py, dict_ptr) };
                let built = with_critical_section(&names, || {
                    with_critical_section(row_list, || -> PyResult<bool> {
                        let keys = unsafe { key_slice(&names) };
                        if keys.len() != row_len || row_list.len() != row_len {
                            return Ok(false);
                        }
                        for (i, &key) in keys.iter().enumerate() {
                            if unsafe { ffi::PyUnicode_CheckExact(key) } == 0 {
                                return Ok(false);
                            }
                            let val = unsafe { ffi::PyList_GET_ITEM(row_list.as_ptr(), i as _) };
                            if unsafe { ffi::PyDict_SetItem(dict.as_ptr(), key, val) } < 0 {
                                return Err(PyErr::fetch(py));
                            }
                        }
                        Ok(true)
                    })
                })?;
                if built {
                    return Ok(dict.unbind());
                }
            }
        }
        self.finish_row.call1(py, (owner, row))
    }
}

#[derive(Default)]
pub(crate) struct DictHeaderCache(OnceLock<DictHeader>);

struct DictHeader {
    skip_empty: bool,
    dense_verified: bool,
    keys: Py<PyTuple>,
    template: Py<PyAny>,
    hashes: Box<[ffi::Py_hash_t]>,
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
            let dense_verified = template.len()? == items.len()
                && crate::py_writer::dict::dense::supported(py)
                && unsafe {
                    crate::py_writer::dict::dense::entries(template.as_ptr(), items.len())
                }
                .is_some_and(|entries| entries.iter().zip(items).all(|(e, &k)| e.key == k));
            let hashes = items
                .iter()
                .map(|&key| unsafe { ffi::PyObject_Hash(key) })
                .collect();
            let _ = self.0.set(DictHeader {
                hashes,
                skip_empty,
                dense_verified,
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
    let Some(attrs) = owner.methods.ordinary_attrs(owner.instance)? else {
        return Ok(None);
    };
    if unsafe { ffi::PyFunction_GetCode(getter.as_ptr()) } != code.as_ptr() {
        return Ok(None);
    }
    let py = owner.instance.py();
    // Assigning line_num can release an object installed by an I/O callback.
    // Its finalizer runs before stdlib reads the fieldnames for this row.
    if !attrs
        .get_item(pyo3::intern!(py, "line_num"))?
        .is_some_and(|line| line.is_exact_instance_of::<PyInt>())
    {
        return Ok(None);
    }
    let Some(active) = attrs.get_item(pyo3::intern!(py, "reader"))? else {
        return Ok(None);
    };
    if !owner.active.get_or_init(|| active).is(owner.original) {
        return Ok(None);
    }
    let Some(names) = attrs.get_item(pyo3::intern!(py, "_fieldnames"))? else {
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
    entries_ptr: *mut crate::py_writer::dict::dense::Entry,
    keys: &'cache [*mut ffi::PyObject],
    hashes: &'cache [ffi::Py_hash_t],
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
        if !header.matches(&names) {
            return Ok(None);
        }
        let entries_ptr = if header.dense_verified && count > 0 {
            unsafe { crate::py_writer::dict::dense::entries_mut(dict.as_ptr(), count) }
                .map_or(std::ptr::null_mut(), |entries| entries.as_mut_ptr())
        } else {
            std::ptr::null_mut()
        };
        Ok(Some(Self {
            dict,
            entries_ptr,
            keys,
            skip_empty: header.skip_empty,
            hashes: &header.hashes,
        }))
    }

    #[inline]
    pub(crate) unsafe fn set_owned(&self, i: usize, value: *mut ffi::PyObject) -> PyResult<()> {
        if !self.entries_ptr.is_null() {
            unsafe {
                let slot = &mut (*self.entries_ptr.add(i)).value;
                let old = *slot;
                *slot = value;
                if !old.is_null() {
                    ffi::Py_DECREF(old);
                }
            }
            return Ok(());
        }
        let rc = unsafe {
            _PyDict_SetItem_KnownHash(self.dict.as_ptr(), self.keys[i], value, self.hashes[i])
        };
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
    if n == values.items.len()
        && crate::py_writer::dict::dense::supported(py)
        && let Some(entries) =
            (unsafe { crate::py_writer::dict::dense::entries_mut(dict.as_ptr(), n) })
        && entries.iter().zip(keys).all(|(e, &k)| e.key == k)
    {
        for (entry, new_val) in entries.iter_mut().zip(values.items.drain(..)) {
            let old = entry.value;
            entry.value = new_val;
            if !old.is_null() {
                unsafe { ffi::Py_DECREF(old) };
            }
        }
        return Ok(Some(dict.unbind()));
    }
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
        if unsafe { _PyDict_SetItem_KnownHash(dict.as_ptr(), key, value, header.hashes[i]) } < 0 {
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
