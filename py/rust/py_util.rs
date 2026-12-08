use std::ffi::{c_char, c_int};
use std::ptr;
use std::sync::atomic::{AtomicU32, Ordering};

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::types::PyAny;

#[cfg(not(windows))]
unsafe extern "C" {
    fn _PyDict_NewPresized(minused: ffi::Py_ssize_t) -> *mut ffi::PyObject;
    fn _PyDict_SetItem_KnownHash(
        dict: *mut ffi::PyObject,
        key: *mut ffi::PyObject,
        value: *mut ffi::PyObject,
        hash: ffi::Py_hash_t,
    ) -> c_int;
    fn _PyDict_GetItem_KnownHash(
        dict: *mut ffi::PyObject,
        key: *mut ffi::PyObject,
        hash: ffi::Py_hash_t,
    ) -> *mut ffi::PyObject;
}

/// Allocate a dict presized for `minused` entries.
/// On Windows MSVC, `pyo3-ffi` links via `raw-dylib` without exposing private `_PyDict_*`
/// symbols, so we fall back to the public `pyo3::ffi::PyDict_*` API.
#[inline(always)]
pub unsafe fn dict_new_presized(minused: ffi::Py_ssize_t) -> *mut ffi::PyObject {
    #[cfg(not(windows))]
    {
        unsafe { _PyDict_NewPresized(minused) }
    }
    #[cfg(windows)]
    {
        let _ = minused;
        unsafe { ffi::PyDict_New() }
    }
}

#[inline(always)]
pub unsafe fn dict_set_item_known_hash(
    dict: *mut ffi::PyObject,
    key: *mut ffi::PyObject,
    value: *mut ffi::PyObject,
    hash: ffi::Py_hash_t,
) -> c_int {
    #[cfg(not(windows))]
    {
        unsafe { _PyDict_SetItem_KnownHash(dict, key, value, hash) }
    }
    #[cfg(windows)]
    {
        let _ = hash;
        unsafe { ffi::PyDict_SetItem(dict, key, value) }
    }
}

#[inline(always)]
pub unsafe fn dict_get_item_known_hash(
    dict: *mut ffi::PyObject,
    key: *mut ffi::PyObject,
    hash: ffi::Py_hash_t,
) -> *mut ffi::PyObject {
    #[cfg(not(windows))]
    {
        unsafe { _PyDict_GetItem_KnownHash(dict, key, hash) }
    }
    #[cfg(windows)]
    {
        let _ = hash;
        unsafe { ffi::PyDict_GetItemWithError(dict, key) }
    }
}

#[inline(always)]
pub unsafe fn py_from_owned_ptr(py: Python<'_>, ptr: *mut ffi::PyObject) -> Py<PyAny> {
    unsafe { Bound::from_owned_ptr(py, ptr).unbind() }
}

/// RAII guard for a `Vec<*mut ffi::PyObject>` ensuring every owned reference is decref'd
/// if dropped before transferring ownership into a Python `list`.
pub struct OwnedPyVec {
    pub items: Vec<*mut ffi::PyObject>,
}

impl OwnedPyVec {
    #[inline]
    pub fn with_capacity(cap: usize) -> Self {
        Self {
            items: Vec::with_capacity(cap),
        }
    }

    #[inline]
    pub fn push(&mut self, ptr: *mut ffi::PyObject) {
        self.items.push(ptr);
    }

    /// Consume items into a newly allocated Python `list` of exact length.
    /// Safety: all pointers in `self.items` must be valid owned references.
    #[inline]
    pub unsafe fn drain_to_py_list(&mut self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        let len = self.items.len();
        let list = unsafe { ffi::PyList_New(len as ffi::Py_ssize_t) };
        if list.is_null() {
            return Err(PyErr::fetch(py));
        }
        for (i, ptr) in self.items.drain(..).enumerate() {
            unsafe { ffi::PyList_SET_ITEM(list, i as ffi::Py_ssize_t, ptr) };
        }
        Ok(unsafe { py_from_owned_ptr(py, list) })
    }
}

impl Drop for OwnedPyVec {
    fn drop(&mut self) {
        for &ptr in &self.items {
            if !ptr.is_null() {
                unsafe { ffi::Py_DECREF(ptr) };
            }
        }
    }
}

#[inline(always)]
pub unsafe fn new_py_str(py: Python<'_>, bytes: &[u8]) -> PyResult<*mut ffi::PyObject> {
    let ptr = if bytes.is_empty() {
        ptr::null()
    } else {
        bytes.as_ptr() as *const c_char
    };
    let obj = unsafe { ffi::PyUnicode_FromStringAndSize(ptr, bytes.len() as ffi::Py_ssize_t) };
    if obj.is_null() {
        return Err(PyErr::fetch(py));
    }
    Ok(obj)
}

#[inline(always)]
pub unsafe fn new_field_str(
    py: Python<'_>,
    bytes: &[u8],
    source_is_ascii: bool,
) -> PyResult<*mut ffi::PyObject> {
    unsafe { new_field_str_impl::<false>(py, bytes, source_is_ascii) }
}

/// The caller has verified that every source byte is ASCII.
#[inline(always)]
pub(crate) unsafe fn new_compact_ascii_str(
    py: Python<'_>,
    bytes: &[u8],
) -> PyResult<*mut ffi::PyObject> {
    unsafe { new_field_str_impl::<true>(py, bytes, true) }
}

#[inline(always)]
unsafe fn new_field_str_impl<const COMPACT_ASCII: bool>(
    py: Python<'_>,
    bytes: &[u8],
    source_is_ascii: bool,
) -> PyResult<*mut ffi::PyObject> {
    // A multi-character PyUnicode_New(len, 127) always puts the ASCII bytes
    // immediately after PyASCIIObject. The source kind is verified by the caller.
    let data = |value: *mut ffi::PyObject| unsafe {
        if COMPACT_ASCII {
            value.cast::<ffi::PyASCIIObject>().add(1).cast::<u8>()
        } else {
            ffi::PyUnicode_1BYTE_DATA(value)
        }
    };
    let len = bytes.len();
    if COMPACT_ASCII && len == 1 {
        let value = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
        if value.is_null() {
            return Err(PyErr::fetch(py));
        }
        return Ok(value);
    }
    if len <= 1 {
        return unsafe { new_py_str(py, bytes) };
    }
    // Small fixed-size loads cover the entire field. Their overlap stays
    // within both allocations, including on unaligned field boundaries.
    macro_rules! short_field {
        ($word:ty) => {{
            let width = std::mem::size_of::<$word>();
            let (head, tail) = unsafe {
                (
                    bytes.as_ptr().cast::<$word>().read_unaligned(),
                    bytes
                        .as_ptr()
                        .add(len - width)
                        .cast::<$word>()
                        .read_unaligned(),
                )
            };
            if !source_is_ascii && ((head | tail) & (<$word>::MAX / 255 * 128)) != 0 {
                return unsafe { new_py_str(py, bytes) };
            }
            let value = unsafe { ffi::PyUnicode_New(len as _, 127) };
            if value.is_null() {
                return Err(PyErr::fetch(py));
            }
            unsafe {
                let dest = data(value);
                dest.cast::<$word>().write_unaligned(head);
                dest.add(len - width).cast::<$word>().write_unaligned(tail);
            }
            return Ok(value);
        }};
    }
    match len {
        2..=3 => short_field!(u16),
        4..=7 => short_field!(u32),
        8..=15 => short_field!(u64),
        16..=31 => short_field!(u128),
        _ => (),
    }
    if !source_is_ascii && !bytes.is_ascii() {
        return unsafe { new_py_str(py, bytes) };
    }
    let value = unsafe { ffi::PyUnicode_New(bytes.len() as ffi::Py_ssize_t, 127) };
    if value.is_null() {
        return Err(PyErr::fetch(py));
    }
    unsafe {
        ptr::copy_nonoverlapping(bytes.as_ptr(), data(value), bytes.len());
    }
    Ok(value)
}

// CPython 3.10 can recycle tags after PyType_ClearCache. Versions outside
// the checked range, including all free-threaded builds, perform live checks.
#[inline]
fn type_tag(ty: *mut ffi::PyTypeObject, minor: u8) -> u32 {
    // Only classic CPython has a two-word base object header on these minors.
    // This also keeps the private constructor from enabling free-threaded builds.
    if !(12..=15).contains(&minor)
        || std::mem::size_of::<ffi::PyObject>() != 2 * std::mem::size_of::<usize>()
        || (minor == 12
            && unsafe { ffi::PyType_GetFlags(ty) } & ffi::Py_TPFLAGS_VALID_VERSION_TAG == 0)
    {
        return 0;
    }
    unsafe { (*ty).tp_version_tag }
}

#[inline]
pub(crate) fn guard_type_version(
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
