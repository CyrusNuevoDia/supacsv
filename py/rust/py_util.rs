use std::ffi::{CString, c_char, c_long};
use std::ptr;
use std::sync::atomic::{AtomicU32, Ordering};

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::types::PyAny;

use crate::core::cast::{AutoCast, autocast_unquoted};

#[inline(always)]
pub unsafe fn py_from_owned_ptr(py: Python<'_>, ptr: *mut ffi::PyObject) -> Py<PyAny> {
    unsafe { Bound::from_owned_ptr(py, ptr).unbind() }
}

#[inline(always)]
pub unsafe fn py_from_borrowed_ptr(py: Python<'_>, ptr: *mut ffi::PyObject) -> Py<PyAny> {
    unsafe { Bound::from_borrowed_ptr(py, ptr).unbind() }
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
            unsafe { set_list_item_unchecked(list, i, ptr) };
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
pub unsafe fn set_list_item_unchecked(
    list: *mut ffi::PyObject,
    idx: usize,
    item: *mut ffi::PyObject,
) {
    unsafe {
        ffi::PyList_SET_ITEM(list, idx as ffi::Py_ssize_t, item);
    }
}

/// Build the header table once so each row can copy its finalized dict layout.
pub unsafe fn new_row_template(
    py: Python<'_>,
    keys: impl Iterator<Item = *mut ffi::PyObject>,
) -> PyResult<Py<PyAny>> {
    let template = pyo3::types::PyDict::new(py);
    for key in keys {
        if unsafe { ffi::PyDict_SetItem(template.as_ptr(), key, ffi::Py_None()) } != 0 {
            return Err(PyErr::fetch(py));
        }
    }
    Ok(template.into_any().unbind())
}

#[inline(always)]
pub fn new_py_none(py: Python<'_>) -> *mut ffi::PyObject {
    py.None().into_ptr()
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
pub unsafe fn new_py_str_hashed(py: Python<'_>, bytes: &[u8]) -> PyResult<*mut ffi::PyObject> {
    let obj = unsafe { new_py_str(py, bytes)? };
    if unsafe { ffi::PyObject_Hash(obj) } == -1 {
        unsafe { ffi::Py_DECREF(obj) };
        return Err(PyErr::fetch(py));
    }
    Ok(obj)
}

#[inline(always)]
pub unsafe fn new_py_bool(val: bool) -> *mut ffi::PyObject {
    unsafe { ffi::PyBool_FromLong(c_long::from(val)) }
}

#[inline(always)]
pub unsafe fn new_py_i64(py: Python<'_>, val: i64) -> PyResult<*mut ffi::PyObject> {
    let obj = unsafe { ffi::PyLong_FromLongLong(val) };
    if obj.is_null() {
        return Err(PyErr::fetch(py));
    }
    Ok(obj)
}

#[inline(never)]
pub unsafe fn new_py_bigint(py: Python<'_>, bytes: &[u8]) -> PyResult<*mut ffi::PyObject> {
    let cstr =
        CString::new(bytes).map_err(|e| pyo3::exceptions::PyValueError::new_err(e.to_string()))?;
    let obj = unsafe { ffi::PyLong_FromString(cstr.as_ptr(), ptr::null_mut(), 10) };
    if obj.is_null() {
        return Err(PyErr::fetch(py));
    }
    Ok(obj)
}

#[inline(always)]
pub unsafe fn new_py_f64(py: Python<'_>, val: f64) -> PyResult<*mut ffi::PyObject> {
    let obj = unsafe { ffi::PyFloat_FromDouble(val) };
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
    // Unescaping can only remove bytes. A whole-input ASCII proof therefore
    // also covers scratch fields built by the scanner.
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
    if !source_is_ascii {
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

#[inline(always)]
pub unsafe fn cast_cell_with(
    py: Python<'_>,
    bytes: &[u8],
    quoted: bool,
    cast_auto: bool,
    string: impl FnOnce(&[u8]) -> PyResult<*mut ffi::PyObject>,
) -> PyResult<*mut ffi::PyObject> {
    if !cast_auto || quoted {
        return string(bytes);
    }
    match autocast_unquoted(bytes) {
        AutoCast::Empty => unsafe { new_py_str(py, b"") },
        AutoCast::Int(v) => unsafe { new_py_i64(py, v) },
        AutoCast::BigInt(b) => unsafe { new_py_bigint(py, b) },
        AutoCast::Float(v) => unsafe { new_py_f64(py, v) },
        AutoCast::Bool(v) => Ok(unsafe { new_py_bool(v) }),
        AutoCast::Str(b) => string(b),
    }
}

pub enum CompiledCast {
    Str,
    Number,
    Int,
    Float,
    Bool,
    Custom(Py<PyAny>),
}

pub fn compile_parse_casts(
    py: Python<'_>,
    cast_obj: &Bound<'_, PyAny>,
) -> PyResult<(bool, Option<Vec<CompiledCast>>)> {
    if cast_obj.is_instance_of::<pyo3::types::PyBool>() {
        return Ok((cast_obj.extract::<bool>()?, None));
    }
    if cast_obj.is_instance_of::<pyo3::types::PyString>()
        || cast_obj.is_instance_of::<pyo3::types::PyBytes>()
    {
        return Err(pyo3::exceptions::PyTypeError::new_err(
            "cast must be a bool or sequence of cast types/callables",
        ));
    }
    if let Ok(seq) = cast_obj.cast::<pyo3::types::PySequence>() {
        let len = seq.len()?;
        let mut out = Vec::with_capacity(len);
        let builtins = py.import("builtins")?;
        let py_str_type = builtins.getattr("str")?;
        let py_int_type = builtins.getattr("int")?;
        let py_float_type = builtins.getattr("float")?;
        let py_bool_type = builtins.getattr("bool")?;

        for i in 0..len {
            let item = seq.get_item(i)?;
            if let Ok(name) = item.extract::<String>() {
                match name.to_ascii_lowercase().as_str() {
                    "str" | "string" => out.push(CompiledCast::Str),
                    "number" => out.push(CompiledCast::Number),
                    "int" | "integer" => out.push(CompiledCast::Int),
                    "float" => out.push(CompiledCast::Float),
                    "bool" | "boolean" => out.push(CompiledCast::Bool),
                    _ => {
                        return Err(pyo3::exceptions::PyValueError::new_err(format!(
                            "Unknown cast type: {name}"
                        )));
                    }
                }
            } else if item.is(&py_str_type) {
                out.push(CompiledCast::Str);
            } else if item.is(&py_int_type)
                || item.is(&py_float_type)
                || item.is(&py_bool_type)
                || item.is_callable()
            {
                out.push(CompiledCast::Custom(item.unbind()));
            } else {
                out.push(CompiledCast::Str);
            }
        }
        return Ok((false, Some(out)));
    }
    Err(pyo3::exceptions::PyTypeError::new_err(
        "cast must be a bool or sequence of cast types/callables",
    ))
}

#[inline]
pub unsafe fn apply_compiled_cast(
    py: Python<'_>,
    cast: &CompiledCast,
    bytes: &[u8],
) -> PyResult<*mut ffi::PyObject> {
    match cast {
        CompiledCast::Str => unsafe { new_py_str(py, bytes) },
        CompiledCast::Number => {
            if bytes.is_empty() {
                return unsafe { new_py_i64(py, 0) };
            }
            match autocast_unquoted(bytes) {
                AutoCast::Int(v) => unsafe { new_py_i64(py, v) },
                AutoCast::BigInt(b) => unsafe { new_py_bigint(py, b) },
                AutoCast::Float(v) => unsafe { new_py_f64(py, v) },
                _ => {
                    let s = unsafe { py_from_owned_ptr(py, new_py_str(py, bytes)?) };
                    let float_val = py
                        .import("builtins")?
                        .getattr("float")?
                        .call1((s.bind(py),))?;
                    Ok(float_val.into_ptr())
                }
            }
        }
        CompiledCast::Int => {
            if bytes.is_empty() {
                return unsafe { new_py_i64(py, 0) };
            }
            let s = unsafe { py_from_owned_ptr(py, new_py_str(py, bytes)?) };
            let res = py
                .import("builtins")?
                .getattr("int")?
                .call1((s.bind(py),))?;
            Ok(res.into_ptr())
        }
        CompiledCast::Float => {
            if bytes.is_empty() {
                return unsafe { new_py_f64(py, 0.0) };
            }
            let s = unsafe { py_from_owned_ptr(py, new_py_str(py, bytes)?) };
            let res = py
                .import("builtins")?
                .getattr("float")?
                .call1((s.bind(py),))?;
            Ok(res.into_ptr())
        }
        CompiledCast::Bool => {
            let b = !(bytes.is_empty() || bytes == b"false" || bytes == b"0");
            Ok(unsafe { new_py_bool(b) })
        }
        CompiledCast::Custom(func) => {
            let s = unsafe { py_from_owned_ptr(py, new_py_str(py, bytes)?) };
            let res = func.bind(py).call1((s.bind(py),))?;
            Ok(res.into_ptr())
        }
    }
}

/// Extract UTF-8 `&[u8]` from a Python `str` zero-copy when valid UTF-8, or return `Cow::Owned` if lone surrogates exist.
#[inline]
pub fn py_str_as_bytes<'a>(
    s: &'a Bound<'_, pyo3::types::PyString>,
) -> PyResult<std::borrow::Cow<'a, [u8]>> {
    let mut len: ffi::Py_ssize_t = 0;
    let ptr = unsafe { ffi::PyUnicode_AsUTF8AndSize(s.as_ptr(), &mut len) };
    if !ptr.is_null() {
        let slice = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
        return Ok(std::borrow::Cow::Borrowed(slice));
    }
    unsafe { ffi::PyErr_Clear() };
    let encoded = s.call_method1("encode", ("utf-8", "surrogatepass"))?;
    let b = encoded.cast::<pyo3::types::PyBytes>()?;
    Ok(std::borrow::Cow::Owned(b.as_bytes().to_vec()))
}

pub enum VecOrBorrowed {
    PyBytes {
        ptr: *const u8,
        len: usize,
    },
    Slice {
        ptr: *const u8,
        len: usize,
    },
    Buffer {
        _buf: pyo3::buffer::PyBuffer<u8>,
        ptr: *const u8,
        len: usize,
    },
    Owned(Vec<u8>),
}

impl VecOrBorrowed {
    #[inline]
    pub fn as_slice(&self) -> &[u8] {
        match self {
            VecOrBorrowed::PyBytes { ptr, len }
            | VecOrBorrowed::Slice { ptr, len }
            | VecOrBorrowed::Buffer { ptr, len, .. } => {
                if *len == 0 {
                    &[]
                } else {
                    unsafe { std::slice::from_raw_parts(*ptr, *len) }
                }
            }
            VecOrBorrowed::Owned(v) => v.as_slice(),
        }
    }

    #[inline]
    pub fn is_immutable(&self) -> bool {
        matches!(
            self,
            VecOrBorrowed::PyBytes { .. } | VecOrBorrowed::Owned(_)
        )
    }
}

/// Extract contiguous `&[u8]` or owned `Vec<u8>` from any buffer-protocol object (`bytes`, `bytearray`, `memoryview`, etc.).
pub fn extract_buffer_bytes(obj: &Bound<'_, PyAny>) -> PyResult<VecOrBorrowed> {
    if let Ok(b) = obj.cast::<pyo3::types::PyBytes>() {
        let slice = b.as_bytes();
        return Ok(VecOrBorrowed::PyBytes {
            ptr: slice.as_ptr(),
            len: slice.len(),
        });
    }
    if let Ok(ba) = obj.cast::<pyo3::types::PyByteArray>() {
        let slice = unsafe { ba.as_bytes() };
        return Ok(VecOrBorrowed::Slice {
            ptr: slice.as_ptr(),
            len: slice.len(),
        });
    }
    if let Ok(buf) = pyo3::buffer::PyBuffer::<u8>::get(obj) {
        if buf.is_c_contiguous() {
            let len = buf.item_count();
            let ptr = buf.buf_ptr() as *const u8;
            return Ok(VecOrBorrowed::Buffer {
                _buf: buf,
                ptr,
                len,
            });
        }
        let vec = buf.to_vec(obj.py())?;
        return Ok(VecOrBorrowed::Owned(vec));
    }
    Err(pyo3::exceptions::PyTypeError::new_err(
        "Incompatible format!",
    ))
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
