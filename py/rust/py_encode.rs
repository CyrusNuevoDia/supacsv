pub(crate) mod parallel;

use std::ffi::c_char;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::ptr;
use std::sync::Mutex;

use pyo3::exceptions::{PyKeyError, PyTypeError, PyValueError};
use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::types::{
    PyBool, PyByteArray, PyBytes, PyDict, PyList, PyMapping, PyMemoryView, PySequence, PyString,
    PyTuple,
};

use crate::core::encode::{FloatEncoder, write_header_row, write_i64, write_quoted_bytes};
use crate::py_parse::{new_py_str_hashed, py_str_as_bytes};
use crate::py_util::{new_py_str, py_from_owned_ptr};

enum EncodeCast {
    Default,
    Str,
    Null,
    Primitive,
    Custom(Py<PyAny>),
}

enum EncodeHeader {
    Auto,
    Bool(bool),
    Explicit(Vec<Vec<u8>>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EncodeLayout {
    Auto,
    Rows,
    Columns,
}

fn parse_encode_layout(layout: Option<&str>) -> PyResult<EncodeLayout> {
    match layout {
        None => Ok(EncodeLayout::Auto),
        Some("rows") => Ok(EncodeLayout::Rows),
        Some("columns") => Ok(EncodeLayout::Columns),
        Some(other) => Err(PyValueError::new_err(format!(
            "Invalid layout: {other:?}. Expected 'rows' or 'columns'."
        ))),
    }
}

fn parse_encode_header(header_obj: Option<&Bound<'_, PyAny>>) -> PyResult<EncodeHeader> {
    match header_obj {
        None => Ok(EncodeHeader::Auto),
        Some(obj) if obj.is_none() => Ok(EncodeHeader::Auto),
        Some(obj) => {
            if obj.is_instance_of::<PyBool>() {
                Ok(EncodeHeader::Bool(obj.extract::<bool>()?))
            } else if let Ok(seq) = obj.cast::<PySequence>() {
                if obj.is_instance_of::<PyString>()
                    || obj.is_instance_of::<PyBytes>()
                    || obj.is_instance_of::<PyByteArray>()
                {
                    return Err(PyTypeError::new_err(
                        "header must be a bool, None, or sequence of strings",
                    ));
                }
                let len = seq.len()?;
                let mut names = Vec::with_capacity(len);
                for i in 0..len {
                    let s = seq.get_item(i)?.extract::<String>()?;
                    names.push(s.into_bytes());
                }
                Ok(EncodeHeader::Explicit(names))
            } else {
                Err(PyTypeError::new_err(
                    "header must be a bool, None, or sequence of strings",
                ))
            }
        }
    }
}

fn compile_encode_casts(cast_obj: Option<&Bound<'_, PyAny>>) -> PyResult<Option<Vec<EncodeCast>>> {
    let Some(obj) = cast_obj else {
        return Ok(None);
    };
    if obj.is_none() || obj.is_instance_of::<PyBool>() {
        return Ok(None);
    }
    if let Ok(seq) = obj.cast::<PySequence>() {
        if obj.is_instance_of::<PyString>()
            || obj.is_instance_of::<PyBytes>()
            || obj.is_instance_of::<PyByteArray>()
        {
            return Err(PyTypeError::new_err(
                "cast must be a bool or sequence of cast specs",
            ));
        }
        let len = seq.len()?;
        let mut out = Vec::with_capacity(len);
        for i in 0..len {
            let item = seq.get_item(i)?;
            if let Ok(name) = item.extract::<String>() {
                match name.to_ascii_lowercase().as_str() {
                    "str" | "string" => out.push(EncodeCast::Str),
                    "null" => out.push(EncodeCast::Null),
                    "primitive" => out.push(EncodeCast::Primitive),
                    "array" | "object" => out.push(EncodeCast::Default),
                    _ => {
                        return Err(PyValueError::new_err(format!(
                            "Unknown encode cast type: {name}"
                        )));
                    }
                }
            } else if item.is_callable() {
                out.push(EncodeCast::Custom(item.unbind()));
            } else {
                out.push(EncodeCast::Default);
            }
        }
        return Ok(Some(out));
    }
    Err(PyTypeError::new_err(
        "cast must be a bool or sequence of cast specs",
    ))
}

#[inline]
fn write_delimiter(out: &mut Vec<u8>, delimiter: &[u8]) {
    if let [byte] = delimiter {
        out.push(*byte);
    } else {
        out.extend_from_slice(delimiter);
    }
}

#[inline]
fn is_raw_bytes_like(obj: &Bound<'_, PyAny>) -> bool {
    obj.is_instance_of::<PyString>()
        || obj.is_instance_of::<PyBytes>()
        || obj.is_instance_of::<PyByteArray>()
        || obj.is_instance_of::<PyMemoryView>()
}

// `Ok(true)` means no Python callback ran so borrowed container slots stayed valid.
#[inline]
unsafe fn write_builtin_cell(
    py: Python<'_>,
    out: &mut Vec<u8>,
    ptr: *mut ffi::PyObject,
    ibuf: &mut itoa::Buffer,
    floats: &mut FloatEncoder,
) -> PyResult<bool> {
    unsafe {
        if ptr.is_null() || ptr == ffi::Py_None() {
            return Ok(true);
        }
        if ffi::PyUnicode_CheckExact(ptr) != 0 {
            let mut len = 0;
            let utf8 = ffi::PyUnicode_AsUTF8AndSize(ptr, &mut len);
            if utf8.is_null() {
                ffi::PyErr_Clear();
                return Ok(false);
            }
            write_quoted_bytes(out, std::slice::from_raw_parts(utf8.cast(), len as usize));
        } else if ffi::PyLong_CheckExact(ptr) != 0 {
            let mut overflow = 0;
            let n = ffi::PyLong_AsLongLongAndOverflow(ptr, &mut overflow);
            if overflow != 0 {
                return Ok(false);
            }
            write_i64(out, n, ibuf);
        } else if ffi::PyFloat_CheckExact(ptr) != 0 {
            floats.write(py, out, ffi::PyFloat_AS_DOUBLE(ptr))?;
        } else if ffi::PyBool_Check(ptr) != 0 {
            out.extend_from_slice(if ptr == ffi::Py_True() {
                b"true"
            } else {
                b"false"
            });
        } else {
            return Ok(false);
        }
        Ok(true)
    }
}

#[inline]
unsafe fn write_py_cell_default(
    py: Python<'_>,
    out: &mut Vec<u8>,
    ptr: *mut ffi::PyObject,
    ibuf: &mut itoa::Buffer,
    floats: &mut FloatEncoder,
) -> PyResult<()> {
    if unsafe { write_builtin_cell(py, out, ptr, ibuf, floats)? } {
        return Ok(());
    }
    unsafe { write_other_cell(py, out, ptr, ibuf, floats) }
}

#[cold]
unsafe fn write_other_cell(
    py: Python<'_>,
    out: &mut Vec<u8>,
    ptr: *mut ffi::PyObject,
    ibuf: &mut itoa::Buffer,
    floats: &mut FloatEncoder,
) -> PyResult<()> {
    unsafe {
        if ffi::PyLong_CheckExact(ptr) != 0 {
            let obj = Bound::from_borrowed_ptr(py, ptr);
            let s = obj.str()?;
            let cow = py_str_as_bytes(&s)?;
            out.extend_from_slice(cow.as_ref());
            return Ok(());
        }
        let obj = Bound::from_borrowed_ptr(py, ptr);
        if let Ok(s) = obj.cast::<PyString>() {
            let cow = py_str_as_bytes(s)?;
            write_quoted_bytes(out, cow.as_ref());
        } else if let Ok(v) = obj.extract::<i64>() {
            write_i64(out, v, ibuf);
        } else if ffi::PyLong_Check(ptr) != 0 {
            // Preserve oversized integer subclasses as decimal text rather than lossy f64.
            let s = obj.str()?;
            let cow = py_str_as_bytes(&s)?;
            out.extend_from_slice(cow.as_ref());
        } else if let Ok(v) = obj.extract::<f64>() {
            floats.write(py, out, v)?;
        } else {
            let s = obj.str()?;
            let cow = py_str_as_bytes(&s)?;
            write_quoted_bytes(out, cow.as_ref());
        }
        Ok(())
    }
}

unsafe fn write_py_cell_cast(
    py: Python<'_>,
    out: &mut Vec<u8>,
    ptr: *mut ffi::PyObject,
    cast: &EncodeCast,
    ibuf: &mut itoa::Buffer,
    floats: &mut FloatEncoder,
) -> PyResult<()> {
    unsafe {
        match cast {
            EncodeCast::Default => write_py_cell_default(py, out, ptr, ibuf, floats),
            EncodeCast::Null => Ok(()),
            EncodeCast::Str => {
                if ptr.is_null() || ptr == ffi::Py_None() {
                    write_quoted_bytes(out, b"null");
                    return Ok(());
                }
                let obj = Bound::from_borrowed_ptr(py, ptr);
                if obj.is_instance_of::<PyBool>() {
                    let b = obj.extract::<bool>()?;
                    write_quoted_bytes(out, if b { b"true" } else { b"false" });
                    return Ok(());
                }
                let s = obj.str()?;
                let cow = py_str_as_bytes(&s)?;
                write_quoted_bytes(out, cow.as_ref());
                Ok(())
            }
            EncodeCast::Primitive => {
                if ptr.is_null() || ptr == ffi::Py_None() {
                    return Ok(());
                }
                if ffi::PyBool_Check(ptr) != 0 {
                    let is_true = ptr == ffi::Py_True();
                    out.extend_from_slice(if is_true { b"true" } else { b"false" });
                    return Ok(());
                }
                let obj = Bound::from_borrowed_ptr(py, ptr);
                let s = obj.str()?;
                let cow = py_str_as_bytes(&s)?;
                out.extend_from_slice(cow.as_ref());
                Ok(())
            }
            EncodeCast::Custom(func) => {
                let arg = if ptr.is_null() {
                    py.None().into_bound(py)
                } else {
                    Bound::from_borrowed_ptr(py, ptr).to_owned()
                };
                let res = func.bind(py).call1((arg,))?;
                if res.is_none() {
                    return Ok(());
                }
                if let Ok(s) = res.cast::<PyString>() {
                    let cow = py_str_as_bytes(s)?;
                    out.extend_from_slice(cow.as_ref());
                } else if res.is_instance_of::<PyBool>() {
                    let b = res.extract::<bool>()?;
                    out.extend_from_slice(if b { b"true" } else { b"false" });
                } else {
                    let s = res.str()?;
                    let cow = py_str_as_bytes(&s)?;
                    out.extend_from_slice(cow.as_ref());
                }
                Ok(())
            }
        }
    }
}

#[inline]
unsafe fn write_cell_with_spec(
    py: Python<'_>,
    out: &mut Vec<u8>,
    ptr: *mut ffi::PyObject,
    cast: Option<&EncodeCast>,
    ibuf: &mut itoa::Buffer,
    floats: &mut FloatEncoder,
) -> PyResult<()> {
    match cast {
        None => unsafe { write_py_cell_default(py, out, ptr, ibuf, floats) },
        Some(cs) => unsafe { write_py_cell_cast(py, out, ptr, cs, ibuf, floats) },
    }
}

fn resolve_builtin_frozendict_type(py: Python<'_>) -> Option<Bound<'_, PyAny>> {
    let v = py.version_info();
    if (v.major, v.minor) < (3, 15) {
        return None;
    }
    py.import("builtins")
        .ok()
        .and_then(|m| m.getattr("frozendict").ok())
}

enum MappingKind<'py> {
    ExactDict(Bound<'py, PyDict>),
    // PEP 814 builtins.frozendict (Python 3.15+) uses PyDictObject layout for PyDict_Next/GetItemRef.
    ExactFrozenDict(Bound<'py, PyAny>),
    DictSubclass(Bound<'py, PyDict>),
    Mapping(Bound<'py, PyMapping>),
}

impl<'py> MappingKind<'py> {
    fn from_bound(
        obj: &Bound<'py, PyAny>,
        builtin_frozendict: Option<&Bound<'_, PyAny>>,
    ) -> Option<Self> {
        if obj.is_exact_instance_of::<PyDict>() {
            return obj.cast::<PyDict>().ok().cloned().map(Self::ExactDict);
        }
        if let Some(fd_ty) = builtin_frozendict
            && unsafe { ffi::Py_TYPE(obj.as_ptr()) == fd_ty.as_ptr().cast() }
        {
            return Some(Self::ExactFrozenDict(obj.clone()));
        }
        if let Ok(d) = obj.cast::<PyDict>() {
            return Some(Self::DictSubclass(d.clone()));
        }
        obj.cast::<PyMapping>().ok().cloned().map(Self::Mapping)
    }

    fn is_empty(&self) -> PyResult<bool> {
        match self {
            Self::ExactDict(d) | Self::DictSubclass(d) => Ok(d.is_empty()),
            Self::ExactFrozenDict(fd) => Ok(unsafe { ffi::PyDict_Size(fd.as_ptr()) } == 0),
            Self::Mapping(m) => m.is_empty(),
        }
    }

    fn items_snapshot(
        &self,
        py: Python<'py>,
    ) -> PyResult<Vec<(Bound<'py, PyAny>, Bound<'py, PyAny>)>> {
        match self {
            Self::ExactDict(d) => {
                // Snapshot under critical section so free-threaded mutations or __str__ cannot race iteration.
                let items = pyo3::sync::critical_section::with_critical_section(d, || {
                    let mut pairs = Vec::with_capacity(d.len());
                    for (k, v) in d.iter() {
                        pairs.push((k.unbind(), v.unbind()));
                    }
                    pairs
                });
                Ok(items
                    .into_iter()
                    .map(|(k, v)| (k.into_bound(py), v.into_bound(py)))
                    .collect())
            }
            Self::ExactFrozenDict(fd) => {
                let len = unsafe { ffi::PyDict_Size(fd.as_ptr()) }.max(0) as usize;
                let mut pairs = Vec::with_capacity(len);
                let mut pos: ffi::Py_ssize_t = 0;
                let mut key = ptr::null_mut();
                let mut value = ptr::null_mut();
                while unsafe { ffi::PyDict_Next(fd.as_ptr(), &mut pos, &mut key, &mut value) } != 0
                {
                    let k = unsafe { Bound::from_borrowed_ptr(py, key) };
                    let v = unsafe { Bound::from_borrowed_ptr(py, value) };
                    pairs.push((k, v));
                }
                Ok(pairs)
            }
            // Dict subclasses (e.g. OrderedDict) and generic Mappings respect .items() order.
            Self::DictSubclass(d) => {
                let m = d.as_any().cast::<PyMapping>()?;
                mapping_items_list(m)
            }
            Self::Mapping(m) => mapping_items_list(m),
        }
    }

    fn get_opt(
        &self,
        py: Python<'py>,
        key: &Bound<'py, PyAny>,
    ) -> PyResult<Option<Bound<'py, PyAny>>> {
        match self {
            Self::ExactDict(d) | Self::DictSubclass(d) => d.get_item(key),
            Self::ExactFrozenDict(fd) => {
                let mut result = ptr::null_mut();
                match unsafe {
                    ffi::compat::PyDict_GetItemRef(fd.as_ptr(), key.as_ptr(), &mut result)
                } {
                    ..=-1 => Err(PyErr::fetch(py)),
                    0 => Ok(None),
                    1.. => Ok(Some(unsafe { Bound::from_owned_ptr(py, result) })),
                }
            }
            Self::Mapping(m) => match m.get_item(key) {
                Ok(val) => Ok(Some(val)),
                Err(err) if err.is_instance_of::<PyKeyError>(py) => Ok(None),
                Err(err) => Err(err),
            },
        }
    }
}

fn mapping_items_list<'py>(
    m: &Bound<'py, PyMapping>,
) -> PyResult<Vec<(Bound<'py, PyAny>, Bound<'py, PyAny>)>> {
    let list = m.items()?;
    let mut pairs = Vec::with_capacity(list.len());
    for pair in list.iter() {
        let seq = pair
            .cast::<PySequence>()
            .map_err(|_| PyTypeError::new_err("Incompatible format!"))?;
        if seq.len()? != 2 {
            return Err(PyTypeError::new_err("Incompatible format!"));
        }
        pairs.push((seq.get_item(0)?, seq.get_item(1)?));
    }
    Ok(pairs)
}

#[inline]
fn is_mapping(obj: &Bound<'_, PyAny>) -> bool {
    obj.is_instance_of::<PyDict>() || obj.cast::<PyMapping>().is_ok()
}

fn is_valid_columnar_vector(obj: &Bound<'_, PyAny>) -> bool {
    if obj.is_instance_of::<PyString>()
        || obj.is_instance_of::<PyBytes>()
        || obj.is_instance_of::<PyByteArray>()
        || is_mapping(obj)
    {
        return false;
    }
    obj.is_instance_of::<PyList>()
        || obj.is_instance_of::<PyTuple>()
        || pyo3::buffer::PyBuffer::<u8>::get(obj).is_ok()
        || pyo3::buffer::PyBuffer::<i64>::get(obj).is_ok()
        || pyo3::buffer::PyBuffer::<f64>::get(obj).is_ok()
        || obj.cast::<PySequence>().is_ok()
}

enum ColumnVector<'py> {
    Empty,
    I64Slice(Vec<i64>),
    F64Slice(Vec<f64>),
    PyList(Bound<'py, PyList>),
    PyTuple(Bound<'py, PyTuple>),
    PySeq(Bound<'py, PySequence>),
}

impl<'py> ColumnVector<'py> {
    fn from_bound(obj: &Bound<'py, PyAny>) -> PyResult<Self> {
        if let Ok(list) = obj.cast_exact::<PyList>() {
            return Ok(ColumnVector::PyList(list.clone()));
        }
        if let Ok(tuple) = obj.cast_exact::<PyTuple>() {
            return Ok(ColumnVector::PyTuple(tuple.clone()));
        }
        if let Ok(buf) = pyo3::buffer::PyBuffer::<f64>::get(obj)
            && buf.dimensions() == 1
            && buf.is_c_contiguous()
            && buf.item_size() == 8
            && buf.format().to_str() == Ok("d")
            && let Ok(v) = buf.to_vec(obj.py())
        {
            return Ok(ColumnVector::F64Slice(v));
        }
        if let Ok(buf) = pyo3::buffer::PyBuffer::<i64>::get(obj)
            && buf.dimensions() == 1
            && buf.is_c_contiguous()
            && buf.item_size() == 8
            && buf.format().to_str() == Ok("q")
            && let Ok(v) = buf.to_vec(obj.py())
        {
            return Ok(ColumnVector::I64Slice(v));
        }
        if let Ok(seq) = obj.cast::<PySequence>() {
            return Ok(ColumnVector::PySeq(seq.clone()));
        }
        Err(PyTypeError::new_err("Incompatible format!"))
    }

    fn len(&self) -> PyResult<usize> {
        match self {
            ColumnVector::Empty => Ok(0),
            ColumnVector::I64Slice(v) => Ok(v.len()),
            ColumnVector::F64Slice(v) => Ok(v.len()),
            ColumnVector::PyList(l) => Ok(l.len()),
            ColumnVector::PyTuple(t) => Ok(t.len()),
            ColumnVector::PySeq(s) => s.len(),
        }
    }

    #[inline]
    unsafe fn write_cell(
        &self,
        py: Python<'py>,
        row: usize,
        out: &mut Vec<u8>,
        cast: Option<&EncodeCast>,
        ibuf: &mut itoa::Buffer,
        floats: &mut FloatEncoder,
    ) -> PyResult<()> {
        unsafe {
            match self {
                ColumnVector::Empty => {
                    if let Some(c) = cast {
                        write_py_cell_cast(py, out, ffi::Py_None(), c, ibuf, floats)?;
                    }
                    Ok(())
                }
                ColumnVector::I64Slice(v) => {
                    if row >= v.len() {
                        if let Some(c) = cast {
                            write_py_cell_cast(py, out, ffi::Py_None(), c, ibuf, floats)?;
                        }
                        return Ok(());
                    }
                    match cast {
                        None | Some(EncodeCast::Default) | Some(EncodeCast::Primitive) => {
                            write_i64(out, v[row], ibuf);
                            Ok(())
                        }
                        Some(c) => {
                            let ptr = ffi::PyLong_FromLongLong(v[row]);
                            if ptr.is_null() {
                                return Err(PyErr::fetch(py));
                            }
                            let res = write_py_cell_cast(py, out, ptr, c, ibuf, floats);
                            ffi::Py_DECREF(ptr);
                            res
                        }
                    }
                }
                ColumnVector::F64Slice(v) => {
                    if row >= v.len() {
                        if let Some(c) = cast {
                            write_py_cell_cast(py, out, ffi::Py_None(), c, ibuf, floats)?;
                        }
                        return Ok(());
                    }
                    match cast {
                        None | Some(EncodeCast::Default) | Some(EncodeCast::Primitive) => {
                            floats.write(py, out, v[row])
                        }
                        Some(c) => {
                            let ptr = ffi::PyFloat_FromDouble(v[row]);
                            if ptr.is_null() {
                                return Err(PyErr::fetch(py));
                            }
                            let res = write_py_cell_cast(py, out, ptr, c, ibuf, floats);
                            ffi::Py_DECREF(ptr);
                            res
                        }
                    }
                }
                ColumnVector::PyList(list) => {
                    // Keep the item alive after unlocking because custom casts can mutate the list.
                    let item = pyo3::sync::critical_section::with_critical_section(list, || {
                        (row < list.len()).then(|| list.get_item(row)).transpose()
                    })?;
                    let ptr = item.as_ref().map_or(ffi::Py_None(), Bound::as_ptr);
                    write_cell_with_spec(py, out, ptr, cast, ibuf, floats)
                }
                ColumnVector::PyTuple(tuple) => {
                    let item = (row < tuple.len())
                        .then(|| tuple.get_item(row))
                        .transpose()?;
                    let ptr = item.as_ref().map_or(ffi::Py_None(), Bound::as_ptr);
                    write_cell_with_spec(py, out, ptr, cast, ibuf, floats)
                }
                ColumnVector::PySeq(seq) => {
                    let len = seq.len()?;
                    if row >= len {
                        if let Some(c) = cast {
                            write_py_cell_cast(py, out, ffi::Py_None(), c, ibuf, floats)?;
                        }
                        return Ok(());
                    }
                    let item = seq.get_item(row)?;
                    write_cell_with_spec(py, out, item.as_ptr(), cast, ibuf, floats)
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn encode_columnar_columns<'py>(
    py: Python<'py>,
    cols: &[ColumnVector<'py>],
    row_count: usize,
    headers: Option<&[String]>,
    explicit_header: bool,
    should_emit_header: bool,
    delim: &[u8],
    nl: &[u8],
    casts: Option<&[EncodeCast]>,
    ibuf: &mut itoa::Buffer,
) -> PyResult<Vec<u8>> {
    let col_hint = headers.map_or(cols.len(), |h| h.len()).max(1);
    let mut floats = FloatEncoder::new(row_count);
    let mut out = Vec::with_capacity(row_count * (col_hint * 12));

    if should_emit_header
        && let Some(ks) = headers
        && (!ks.is_empty() || explicit_header)
    {
        write_header_row(&mut out, ks.iter().map(String::as_bytes), delim);
        out.extend_from_slice(nl);
    }

    for r in 0..row_count {
        if r > 0 {
            out.extend_from_slice(nl);
        }
        for (c, col_vec) in cols.iter().enumerate() {
            if c > 0 {
                write_delimiter(&mut out, delim);
            }
            let cast_spec = casts.and_then(|cs| cs.get(c));
            unsafe { col_vec.write_cell(py, r, &mut out, cast_spec, ibuf, &mut floats)? };
        }
    }
    Ok(out)
}

// `PyDict_Next` walks internal buckets in order and works identically for `dict` and 3.15 `frozendict`.
#[inline]
#[allow(clippy::too_many_arguments)]
unsafe fn try_write_dict_next_fast(
    py: Python<'_>,
    dict_ptr: *mut ffi::PyObject,
    lookup_keys: &[Py<PyAny>],
    ordered_values: &mut Vec<*mut ffi::PyObject>,
    out: &mut Vec<u8>,
    delim: &[u8],
    ibuf: &mut itoa::Buffer,
    floats: &mut FloatEncoder,
) -> PyResult<usize> {
    let size = unsafe { ffi::PyDict_Size(dict_ptr) };
    if size < 0 || size as usize != lookup_keys.len() {
        return Ok(0);
    }
    ordered_values.clear();
    let mut pos: ffi::Py_ssize_t = 0;
    for expected in lookup_keys {
        let mut key = ptr::null_mut();
        let mut value = ptr::null_mut();
        if unsafe { ffi::PyDict_Next(dict_ptr, &mut pos, &mut key, &mut value) } == 0
            || key != expected.as_ptr()
        {
            return Ok(0);
        }
        ordered_values.push(value);
    }

    let mut written = 0;
    for &value in ordered_values.iter() {
        let before = out.len();
        if written > 0 {
            write_delimiter(out, delim);
        }
        if !unsafe { write_builtin_cell(py, out, value, ibuf, floats)? } {
            out.truncate(before);
            return Ok(written);
        }
        written += 1;
    }
    Ok(written)
}

#[allow(clippy::too_many_arguments)]
fn encode_rows_or_columnar(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delimiter: &str,
    newline: &str,
    header_opt: Option<&Bound<'_, PyAny>>,
    cast_opt: Option<&Bound<'_, PyAny>>,
    emit_header_flag: Option<bool>,
    explicit_keys: Option<&[String]>,
    layout_opt: Option<&str>,
) -> PyResult<(Vec<u8>, Option<Vec<String>>, usize)> {
    let delim = delimiter.as_bytes();
    let nl = newline.as_bytes();
    let header_mode = parse_encode_header(header_opt)?;
    let casts = compile_encode_casts(cast_opt)?;
    let layout = parse_encode_layout(layout_opt)?;
    let builtin_frozendict = resolve_builtin_frozendict_type(py);
    let mut ibuf = itoa::Buffer::new();

    if let Some(mapping) = MappingKind::from_bound(data, builtin_frozendict.as_ref()) {
        if layout == EncodeLayout::Rows {
            return Err(PyTypeError::new_err("Incompatible format!"));
        }
        if mapping.is_empty()? {
            return Err(PyTypeError::new_err("Incompatible format!"));
        }
        let items = mapping.items_snapshot(py)?;
        for (_, v) in &items {
            if !is_valid_columnar_vector(v) {
                return Err(PyTypeError::new_err("Incompatible format!"));
            }
        }

        let (keys, cols, mut row_count) = match &header_mode {
            EncodeHeader::Explicit(names) => {
                let keys: Vec<String> = names
                    .iter()
                    .map(|b| String::from_utf8_lossy(b).into_owned())
                    .collect();
                let mut cols = Vec::with_capacity(keys.len());
                let mut row_count = 0usize;
                for k in &keys {
                    let k_py = PyString::new(py, k);
                    match mapping.get_opt(py, k_py.as_any())? {
                        Some(v) => {
                            let cv = ColumnVector::from_bound(&v)?;
                            row_count = row_count.max(cv.len()?);
                            cols.push(cv);
                        }
                        None => cols.push(ColumnVector::Empty),
                    }
                }
                (keys, cols, row_count)
            }
            _ => {
                let mut keys = Vec::with_capacity(items.len());
                let mut cols = Vec::with_capacity(items.len());
                let mut row_count = 0usize;
                for (k, v) in &items {
                    keys.push(k.str()?.extract::<String>()?);
                    let cv = ColumnVector::from_bound(v)?;
                    row_count = row_count.max(cv.len()?);
                    cols.push(cv);
                }
                (keys, cols, row_count)
            }
        };

        if row_count == 0 && matches!(header_mode, EncodeHeader::Explicit(_)) {
            for (_, v) in &items {
                let cv = ColumnVector::from_bound(v)?;
                row_count = row_count.max(cv.len()?);
            }
        }
        if row_count == 0 {
            return Ok((Vec::new(), Some(keys), 0));
        }

        let should_emit_header = match emit_header_flag {
            Some(f) => f,
            None => match &header_mode {
                EncodeHeader::Auto => true,
                EncodeHeader::Bool(b) => *b,
                EncodeHeader::Explicit(_) => true,
            },
        };

        let out = encode_columnar_columns(
            py,
            &cols,
            row_count,
            Some(&keys),
            matches!(header_mode, EncodeHeader::Explicit(_)),
            should_emit_header,
            delim,
            nl,
            casts.as_deref(),
            &mut ibuf,
        )?;
        return Ok((out, Some(keys), row_count));
    }

    if is_raw_bytes_like(data) {
        return Err(PyTypeError::new_err("Incompatible format!"));
    }
    let seq = data
        .cast::<PySequence>()
        .map_err(|_| PyTypeError::new_err("Incompatible format!"))?;
    let total_outer = seq.len()?;
    if total_outer == 0 {
        return Ok((Vec::new(), None, 0));
    }

    if layout == EncodeLayout::Columns {
        let mut cols = Vec::with_capacity(total_outer);
        let mut row_count = 0usize;
        for c in 0..total_outer {
            let col_obj = seq.get_item(c)?;
            if !is_valid_columnar_vector(&col_obj) {
                return Err(PyTypeError::new_err("Incompatible format!"));
            }
            let cv = ColumnVector::from_bound(&col_obj)?;
            row_count = row_count.max(cv.len()?);
            cols.push(cv);
        }
        let explicit_names = match &header_mode {
            EncodeHeader::Explicit(names) => Some(
                names
                    .iter()
                    .map(|b| String::from_utf8_lossy(b).into_owned())
                    .collect::<Vec<_>>(),
            ),
            _ => None,
        };
        if row_count == 0 {
            return Ok((Vec::new(), explicit_names, 0));
        }
        let should_emit_header = match emit_header_flag {
            Some(f) => f,
            None => matches!(header_mode, EncodeHeader::Explicit(_)),
        };
        let out = encode_columnar_columns(
            py,
            &cols,
            row_count,
            explicit_names.as_deref(),
            explicit_names.is_some(),
            should_emit_header,
            delim,
            nl,
            casts.as_deref(),
            &mut ibuf,
        )?;
        return Ok((out, explicit_names, row_count));
    }

    let first_row = seq.get_item(0)?;
    let first_mapping = MappingKind::from_bound(&first_row, builtin_frozendict.as_ref());
    let is_dict_mode = first_mapping.is_some();
    if !is_dict_mode && (is_raw_bytes_like(&first_row) || first_row.cast::<PySequence>().is_err()) {
        return Err(PyTypeError::new_err("Incompatible format!"));
    }

    let mut lookup_keys = Vec::new();
    let resolved_keys: Option<Vec<String>> = if let Some(m0) = first_mapping {
        if let Some(ek) = explicit_keys {
            Some(ek.to_vec())
        } else if let EncodeHeader::Explicit(names) = &header_mode {
            Some(
                names
                    .iter()
                    .map(|b| String::from_utf8_lossy(b).into_owned())
                    .collect(),
            )
        } else {
            let items0 = m0.items_snapshot(py)?;
            let mut ks = Vec::with_capacity(items0.len());
            lookup_keys.reserve(items0.len());
            for (key, _) in items0 {
                // Rows produced by parse() share exact str key pointers, allowing pointer-identity hits.
                if let Ok(text) = key.cast_exact::<PyString>() {
                    ks.push(text.to_str()?.to_owned());
                    lookup_keys.push(key.unbind());
                } else {
                    let name = key.str()?.extract::<String>()?;
                    let ptr = unsafe { new_py_str_hashed(py, name.as_bytes())? };
                    lookup_keys.push(unsafe { py_from_owned_ptr(py, ptr) });
                    ks.push(name);
                }
            }
            Some(ks)
        }
    } else if let EncodeHeader::Explicit(names) = &header_mode {
        Some(
            names
                .iter()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .collect(),
        )
    } else {
        None
    };

    let should_emit_header = match emit_header_flag {
        Some(f) => f,
        None => match &header_mode {
            EncodeHeader::Auto => is_dict_mode,
            EncodeHeader::Bool(b) => *b,
            EncodeHeader::Explicit(_) => true,
        },
    };

    let mut floats = FloatEncoder::new(total_outer);
    let mut out = Vec::with_capacity(total_outer * 48);

    if should_emit_header
        && let Some(ref ks) = resolved_keys
        && (!ks.is_empty() || matches!(header_mode, EncodeHeader::Explicit(_)))
    {
        write_header_row(&mut out, ks.iter().map(String::as_bytes), delim);
        out.extend_from_slice(nl);
    }

    let is_outer_list = data.is_exact_instance_of::<PyList>();
    let is_outer_tuple = !is_outer_list && data.is_exact_instance_of::<PyTuple>();

    if is_dict_mode {
        let ks = resolved_keys.as_ref().unwrap();
        if lookup_keys.is_empty() {
            lookup_keys.reserve(ks.len());
            for k in ks {
                let ptr = unsafe { new_py_str_hashed(py, k.as_bytes())? };
                lookup_keys.push(unsafe { py_from_owned_ptr(py, ptr) });
            }
        }

        let mut ordered_values = Vec::with_capacity(lookup_keys.len());
        for r in 0..total_outer {
            if r > 0 {
                out.extend_from_slice(nl);
            }
            let row_obj = get_outer_item(data, seq, is_outer_list, is_outer_tuple, r)?;
            let row_map = MappingKind::from_bound(&row_obj, builtin_frozendict.as_ref())
                .ok_or_else(|| PyTypeError::new_err("Incompatible format!"))?;

            let mut written = 0;
            if casts.is_none() {
                match &row_map {
                    MappingKind::ExactDict(row_dict) => {
                        written = pyo3::sync::critical_section::with_critical_section(
                            row_dict,
                            || unsafe {
                                try_write_dict_next_fast(
                                    py,
                                    row_dict.as_ptr(),
                                    &lookup_keys,
                                    &mut ordered_values,
                                    &mut out,
                                    delim,
                                    &mut ibuf,
                                    &mut floats,
                                )
                            },
                        )?;
                    }
                    MappingKind::ExactFrozenDict(row_fd) => {
                        written = unsafe {
                            try_write_dict_next_fast(
                                py,
                                row_fd.as_ptr(),
                                &lookup_keys,
                                &mut ordered_values,
                                &mut out,
                                delim,
                                &mut ibuf,
                                &mut floats,
                            )
                        }?;
                    }
                    MappingKind::DictSubclass(_) | MappingKind::Mapping(_) => {}
                }
            }

            for (c, k_obj) in lookup_keys.iter().enumerate().skip(written) {
                if c > 0 {
                    write_delimiter(&mut out, delim);
                }
                let value = row_map.get_opt(py, k_obj.bind(py))?;
                let val_ptr = value.as_ref().map_or(ptr::null_mut(), Bound::as_ptr);
                let cast_spec = casts.as_deref().and_then(|cs| cs.get(c));
                unsafe {
                    write_cell_with_spec(py, &mut out, val_ptr, cast_spec, &mut ibuf, &mut floats)?
                };
            }
        }
        return Ok((out, resolved_keys, total_outer));
    }

    for r in 0..total_outer {
        if r > 0 {
            out.extend_from_slice(nl);
        }
        let row_obj = get_outer_item(data, seq, is_outer_list, is_outer_tuple, r)?;

        if let Ok(inner_list) = row_obj.cast_exact::<PyList>() {
            let (n, written) = pyo3::sync::critical_section::with_critical_section(
                inner_list,
                || -> PyResult<(usize, usize)> {
                    let n = inner_list.len();
                    let mut written = 0;
                    if casts.is_none() {
                        while written < n {
                            let value =
                                unsafe { ffi::PyList_GET_ITEM(inner_list.as_ptr(), written as _) };
                            let before = out.len();
                            if written > 0 {
                                write_delimiter(&mut out, delim);
                            }
                            if !unsafe {
                                write_builtin_cell(py, &mut out, value, &mut ibuf, &mut floats)?
                            } {
                                out.truncate(before);
                                break;
                            }
                            written += 1;
                        }
                    }
                    Ok((n, written))
                },
            )?;
            // Resume with owned checked references because custom conversions can mutate or shrink the list.
            for c in written..n {
                let Some(item) =
                    pyo3::sync::critical_section::with_critical_section(inner_list, || {
                        (c < inner_list.len())
                            .then(|| inner_list.get_item(c))
                            .transpose()
                    })?
                else {
                    break;
                };
                if c > 0 {
                    write_delimiter(&mut out, delim);
                }
                let cast_spec = casts.as_deref().and_then(|cs| cs.get(c));
                unsafe {
                    write_cell_with_spec(
                        py,
                        &mut out,
                        item.as_ptr(),
                        cast_spec,
                        &mut ibuf,
                        &mut floats,
                    )?
                };
            }
        } else if let Ok(inner_tuple) = row_obj.cast_exact::<PyTuple>() {
            let n = inner_tuple.len();
            let mut written = 0;
            if casts.is_none() {
                while written < n {
                    let value =
                        unsafe { ffi::PyTuple_GET_ITEM(inner_tuple.as_ptr(), written as _) };
                    let before = out.len();
                    if written > 0 {
                        write_delimiter(&mut out, delim);
                    }
                    if !unsafe { write_builtin_cell(py, &mut out, value, &mut ibuf, &mut floats)? }
                    {
                        out.truncate(before);
                        break;
                    }
                    written += 1;
                }
            }
            for c in written..n {
                if c > 0 {
                    write_delimiter(&mut out, delim);
                }
                let item = inner_tuple.get_item(c)?;
                let cast_spec = casts.as_deref().and_then(|cs| cs.get(c));
                unsafe {
                    write_cell_with_spec(
                        py,
                        &mut out,
                        item.as_ptr(),
                        cast_spec,
                        &mut ibuf,
                        &mut floats,
                    )?
                };
            }
        } else if !is_raw_bytes_like(&row_obj)
            && !is_mapping(&row_obj)
            && let Ok(inner_seq) = row_obj.cast::<PySequence>()
        {
            let n = inner_seq.len()?;
            for c in 0..n {
                if c >= inner_seq.len()? {
                    break;
                }
                if c > 0 {
                    write_delimiter(&mut out, delim);
                }
                let item = inner_seq.get_item(c)?;
                let cast_spec = casts.as_deref().and_then(|cs| cs.get(c));
                unsafe {
                    write_cell_with_spec(
                        py,
                        &mut out,
                        item.as_ptr(),
                        cast_spec,
                        &mut ibuf,
                        &mut floats,
                    )?
                };
            }
        } else {
            return Err(PyTypeError::new_err("Incompatible format!"));
        }
    }

    Ok((out, resolved_keys, total_outer))
}

#[inline]
fn get_outer_item<'py>(
    data: &Bound<'py, PyAny>,
    seq: &Bound<'py, PySequence>,
    is_list: bool,
    is_tuple: bool,
    index: usize,
) -> PyResult<Bound<'py, PyAny>> {
    if is_list {
        data.cast::<PyList>()?.get_item(index)
    } else if is_tuple {
        data.cast::<PyTuple>()?.get_item(index)
    } else {
        seq.get_item(index)
    }
}

#[inline]
fn vec_to_py_bytes(py: Python<'_>, out: &[u8]) -> PyResult<Py<PyAny>> {
    let ptr = if out.is_empty() {
        unsafe { ffi::PyBytes_FromStringAndSize(ptr::null(), 0) }
    } else {
        unsafe {
            ffi::PyBytes_FromStringAndSize(
                out.as_ptr() as *const c_char,
                out.len() as ffi::Py_ssize_t,
            )
        }
    };
    if ptr.is_null() {
        return Err(PyErr::fetch(py));
    }
    Ok(unsafe { py_from_owned_ptr(py, ptr) })
}

#[inline]
fn resolve_sep<'a>(opt: Option<&'a str>, default: &'a str) -> &'a str {
    opt.filter(|s| !s.is_empty()).unwrap_or(default)
}

#[pyfunction]
#[pyo3(signature = (data, delimiter=None, newline=None, header=None, cast=None, layout=None))]
pub fn stringify_py(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    layout: Option<&str>,
) -> PyResult<Py<PyAny>> {
    let delim = resolve_sep(delimiter, ",");
    let nl = resolve_sep(newline, "\r\n");
    if let Some(obj) = parallel::try_stringify_parallel(py, data, delim, nl, header, cast, layout)?
    {
        return Ok(obj);
    }
    let (out, _, _) =
        encode_rows_or_columnar(py, data, delim, nl, header, cast, None, None, layout)?;
    let ptr = unsafe { new_py_str(py, &out)? };
    Ok(unsafe { py_from_owned_ptr(py, ptr) })
}

#[pyfunction]
#[pyo3(signature = (data, delimiter=None, newline=None, header=None, cast=None, layout=None))]
pub fn bytes_py(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    layout: Option<&str>,
) -> PyResult<Py<PyAny>> {
    let delim = resolve_sep(delimiter, ",");
    let nl = resolve_sep(newline, "\r\n");
    if let Some(obj) = parallel::try_bytes_parallel(py, data, delim, nl, header, cast, layout)? {
        return Ok(obj);
    }
    let (out, _, _) =
        encode_rows_or_columnar(py, data, delim, nl, header, cast, None, None, layout)?;
    vec_to_py_bytes(py, &out)
}

#[pyfunction]
#[pyo3(signature = (data, path, delimiter=None, newline=None, header=None, cast=None, layout=None))]
#[allow(clippy::too_many_arguments)]
pub fn dump_path_py(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    path: &str,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    layout: Option<&str>,
) -> PyResult<()> {
    let delim = resolve_sep(delimiter, ",");
    let nl = resolve_sep(newline, "\r\n");
    if parallel::try_dump_path_parallel(py, data, path, delim, nl, header, cast, layout)? {
        return Ok(());
    }
    let (out, _, _) =
        encode_rows_or_columnar(py, data, delim, nl, header, cast, None, None, layout)?;
    py.detach(|| -> std::io::Result<()> {
        let mut f = File::create(path)?;
        f.write_all(&out)?;
        f.flush()
    })?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Stateful StreamEncoder (persistent lookup_keys, FloatEncoder, reusable Vec)
// ---------------------------------------------------------------------------

enum StreamSource {
    Done,
    Sequence {
        obj: Py<PyAny>,
        is_list: bool,
        cursor: usize,
        total: usize,
    },
    Iterator {
        iter: Py<PyAny>,
    },
    Columnar {
        cols: Vec<Option<Py<PyAny>>>,
        keys: Vec<String>,
        explicit_header: bool,
        should_emit_header: bool,
        cursor: usize,
        row_count: usize,
    },
}

struct StreamEncoderState {
    source: StreamSource,
    delim: Vec<u8>,
    nl: Vec<u8>,
    header_mode: EncodeHeader,
    batch_size: usize,
    as_bytes: bool,
    builtin_frozendict: Option<Py<PyAny>>,
    initialized: bool,
    is_dict_mode: bool,
    can_parallel_dict: bool,
    should_emit_header: bool,
    lookup_keys: Vec<Py<PyAny>>,
    resolved_keys: Option<Vec<String>>,
    floats: FloatEncoder,
    buf: Vec<u8>,
    row_batch: Vec<Py<PyAny>>,
}

impl StreamEncoderState {
    fn new(
        py: Python<'_>,
        rows: &Bound<'_, PyAny>,
        delimiter: &str,
        newline: &str,
        header_opt: Option<&Bound<'_, PyAny>>,
        batch_size: usize,
        as_bytes: bool,
    ) -> PyResult<Self> {
        if batch_size == 0 {
            return Err(PyValueError::new_err(
                "batch_size must be a positive integer",
            ));
        }
        if is_raw_bytes_like(rows) {
            return Err(PyTypeError::new_err("Incompatible format!"));
        }
        let header_mode = parse_encode_header(header_opt)?;
        let builtin_frozendict = resolve_builtin_frozendict_type(py);

        let source =
            if let Some(mapping) = MappingKind::from_bound(rows, builtin_frozendict.as_ref()) {
                if mapping.is_empty()? {
                    return Err(PyTypeError::new_err("Incompatible format!"));
                }
                let items = mapping.items_snapshot(py)?;
                for (_, v) in &items {
                    if !is_valid_columnar_vector(v) {
                        return Err(PyTypeError::new_err("Incompatible format!"));
                    }
                }
                let (keys, cols, mut row_count) = match &header_mode {
                    EncodeHeader::Explicit(names) => {
                        let ks: Vec<String> = names
                            .iter()
                            .map(|b| String::from_utf8_lossy(b).into_owned())
                            .collect();
                        let mut cols = Vec::with_capacity(ks.len());
                        let mut rc = 0usize;
                        for k in &ks {
                            let k_py = PyString::new(py, k);
                            match mapping.get_opt(py, k_py.as_any())? {
                                Some(v) => {
                                    let len = columnar_len(&v)?;
                                    rc = rc.max(len);
                                    cols.push(Some(v.clone().unbind()));
                                }
                                None => cols.push(None),
                            }
                        }
                        (ks, cols, rc)
                    }
                    _ => {
                        let mut ks = Vec::with_capacity(items.len());
                        let mut cols = Vec::with_capacity(items.len());
                        let mut rc = 0usize;
                        for (k, v) in &items {
                            ks.push(k.str()?.extract::<String>()?);
                            let len = columnar_len(v)?;
                            rc = rc.max(len);
                            cols.push(Some(v.clone().unbind()));
                        }
                        (ks, cols, rc)
                    }
                };
                if row_count == 0 && matches!(header_mode, EncodeHeader::Explicit(_)) {
                    for (_, v) in &items {
                        row_count = row_count.max(columnar_len(v)?);
                    }
                }
                let should_emit_header = match &header_mode {
                    EncodeHeader::Auto | EncodeHeader::Explicit(_) => true,
                    EncodeHeader::Bool(b) => *b,
                };
                if row_count == 0 {
                    StreamSource::Done
                } else {
                    StreamSource::Columnar {
                        cols,
                        keys,
                        explicit_header: matches!(header_mode, EncodeHeader::Explicit(_)),
                        should_emit_header,
                        cursor: 0,
                        row_count,
                    }
                }
            } else if rows.is_exact_instance_of::<PyList>() {
                let total = rows.cast_exact::<PyList>()?.len();
                if total == 0 {
                    StreamSource::Done
                } else {
                    StreamSource::Sequence {
                        obj: rows.clone().unbind(),
                        is_list: true,
                        cursor: 0,
                        total,
                    }
                }
            } else if rows.is_exact_instance_of::<PyTuple>() {
                let total = rows.cast_exact::<PyTuple>()?.len();
                if total == 0 {
                    StreamSource::Done
                } else {
                    StreamSource::Sequence {
                        obj: rows.clone().unbind(),
                        is_list: false,
                        cursor: 0,
                        total,
                    }
                }
            } else {
                let iter = rows
                    .try_iter()
                    .map_err(|_| PyTypeError::new_err("Incompatible format!"))?;
                StreamSource::Iterator {
                    iter: iter.into_any().unbind(),
                }
            };

        Ok(Self {
            source,
            delim: delimiter.as_bytes().to_vec(),
            nl: newline.as_bytes().to_vec(),
            header_mode,
            batch_size,
            as_bytes,
            builtin_frozendict: builtin_frozendict.map(Bound::unbind),
            initialized: false,
            is_dict_mode: false,
            can_parallel_dict: false,
            should_emit_header: false,
            lookup_keys: Vec::new(),
            resolved_keys: None,
            floats: FloatEncoder::new(batch_size.max(256)),
            buf: Vec::new(),
            row_batch: Vec::new(),
        })
    }

    fn init_from_first_row(
        &mut self,
        py: Python<'_>,
        first_row: &Bound<'_, PyAny>,
    ) -> PyResult<()> {
        let fd_bound = self.builtin_frozendict.as_ref().map(|t| t.bind(py));
        let first_mapping = MappingKind::from_bound(first_row, fd_bound);
        self.is_dict_mode = first_mapping.is_some();
        if !self.is_dict_mode
            && (is_raw_bytes_like(first_row) || first_row.cast::<PySequence>().is_err())
        {
            return Err(PyTypeError::new_err("Incompatible format!"));
        }
        self.should_emit_header = match &self.header_mode {
            EncodeHeader::Auto => self.is_dict_mode,
            EncodeHeader::Bool(b) => *b,
            EncodeHeader::Explicit(_) => true,
        };
        if let Some(m0) = first_mapping {
            let exact_map = matches!(
                m0,
                MappingKind::ExactDict(_) | MappingKind::ExactFrozenDict(_)
            );
            match &self.header_mode {
                EncodeHeader::Explicit(names) => {
                    let ks: Vec<String> = names
                        .iter()
                        .map(|b| String::from_utf8_lossy(b).into_owned())
                        .collect();
                    self.lookup_keys.reserve(ks.len());
                    for k in &ks {
                        let ptr = unsafe { new_py_str_hashed(py, k.as_bytes())? };
                        self.lookup_keys.push(unsafe { py_from_owned_ptr(py, ptr) });
                    }
                    self.resolved_keys = Some(ks);
                    self.can_parallel_dict = false;
                }
                EncodeHeader::Auto | EncodeHeader::Bool(_) => {
                    let items0 = m0.items_snapshot(py)?;
                    let mut ks = Vec::with_capacity(items0.len());
                    self.lookup_keys.reserve(items0.len());
                    let mut all_exact_str = exact_map;
                    for (key, _) in items0 {
                        if let Ok(text) = key.cast_exact::<PyString>() {
                            ks.push(text.to_str()?.to_owned());
                            self.lookup_keys.push(key.unbind());
                        } else {
                            all_exact_str = false;
                            let name = key.str()?.extract::<String>()?;
                            let ptr = unsafe { new_py_str_hashed(py, name.as_bytes())? };
                            self.lookup_keys.push(unsafe { py_from_owned_ptr(py, ptr) });
                            ks.push(name);
                        }
                    }
                    self.resolved_keys = Some(ks);
                    self.can_parallel_dict = all_exact_str;
                }
            }
        } else if let EncodeHeader::Explicit(names) = &self.header_mode {
            self.resolved_keys = Some(
                names
                    .iter()
                    .map(|b| String::from_utf8_lossy(b).into_owned())
                    .collect(),
            );
        }
        Ok(())
    }

    fn encode_batch_seq_into_buf<'py>(
        &mut self,
        py: Python<'py>,
        first: bool,
        mut next_row: impl FnMut(usize) -> PyResult<Bound<'py, PyAny>>,
        count: usize,
    ) -> PyResult<()> {
        let mut ibuf = itoa::Buffer::new();
        self.buf.clear();
        if !first {
            self.buf.extend_from_slice(&self.nl);
        }
        if first
            && self.should_emit_header
            && let Some(ref ks) = self.resolved_keys
            && (!ks.is_empty() || matches!(self.header_mode, EncodeHeader::Explicit(_)))
        {
            write_header_row(&mut self.buf, ks.iter().map(String::as_bytes), &self.delim);
            self.buf.extend_from_slice(&self.nl);
        }

        let fd_bound = self.builtin_frozendict.as_ref().map(|t| t.bind(py));

        if self.is_dict_mode {
            let mut ordered_values = Vec::with_capacity(self.lookup_keys.len());
            for r in 0..count {
                if r > 0 {
                    self.buf.extend_from_slice(&self.nl);
                }
                let row_obj = next_row(r)?;
                let row_map = MappingKind::from_bound(&row_obj, fd_bound)
                    .ok_or_else(|| PyTypeError::new_err("Incompatible format!"))?;
                let mut written = 0;
                match &row_map {
                    MappingKind::ExactDict(row_dict) => {
                        written = pyo3::sync::critical_section::with_critical_section(
                            row_dict,
                            || unsafe {
                                try_write_dict_next_fast(
                                    py,
                                    row_dict.as_ptr(),
                                    &self.lookup_keys,
                                    &mut ordered_values,
                                    &mut self.buf,
                                    &self.delim,
                                    &mut ibuf,
                                    &mut self.floats,
                                )
                            },
                        )?;
                    }
                    MappingKind::ExactFrozenDict(row_fd) => {
                        written = unsafe {
                            try_write_dict_next_fast(
                                py,
                                row_fd.as_ptr(),
                                &self.lookup_keys,
                                &mut ordered_values,
                                &mut self.buf,
                                &self.delim,
                                &mut ibuf,
                                &mut self.floats,
                            )
                        }?;
                    }
                    MappingKind::DictSubclass(_) | MappingKind::Mapping(_) => {}
                }
                for (c, k_obj) in self.lookup_keys.iter().enumerate().skip(written) {
                    if c > 0 {
                        write_delimiter(&mut self.buf, &self.delim);
                    }
                    let value = row_map.get_opt(py, k_obj.bind(py))?;
                    let val_ptr = value.as_ref().map_or(ptr::null_mut(), Bound::as_ptr);
                    unsafe {
                        write_py_cell_default(
                            py,
                            &mut self.buf,
                            val_ptr,
                            &mut ibuf,
                            &mut self.floats,
                        )?;
                    }
                }
            }
            return Ok(());
        }

        for r in 0..count {
            if r > 0 {
                self.buf.extend_from_slice(&self.nl);
            }
            let row_obj = next_row(r)?;
            if let Ok(inner_list) = row_obj.cast_exact::<PyList>() {
                let (n, written) = pyo3::sync::critical_section::with_critical_section(
                    inner_list,
                    || -> PyResult<(usize, usize)> {
                        let n = inner_list.len();
                        let mut written = 0;
                        while written < n {
                            let value =
                                unsafe { ffi::PyList_GET_ITEM(inner_list.as_ptr(), written as _) };
                            let before = self.buf.len();
                            if written > 0 {
                                write_delimiter(&mut self.buf, &self.delim);
                            }
                            if !unsafe {
                                write_builtin_cell(
                                    py,
                                    &mut self.buf,
                                    value,
                                    &mut ibuf,
                                    &mut self.floats,
                                )?
                            } {
                                self.buf.truncate(before);
                                break;
                            }
                            written += 1;
                        }
                        Ok((n, written))
                    },
                )?;
                for c in written..n {
                    let Some(item) =
                        pyo3::sync::critical_section::with_critical_section(inner_list, || {
                            (c < inner_list.len())
                                .then(|| inner_list.get_item(c))
                                .transpose()
                        })?
                    else {
                        break;
                    };
                    if c > 0 {
                        write_delimiter(&mut self.buf, &self.delim);
                    }
                    unsafe {
                        write_py_cell_default(
                            py,
                            &mut self.buf,
                            item.as_ptr(),
                            &mut ibuf,
                            &mut self.floats,
                        )?;
                    }
                }
            } else if let Ok(inner_tuple) = row_obj.cast_exact::<PyTuple>() {
                let n = inner_tuple.len();
                let mut written = 0;
                while written < n {
                    let value =
                        unsafe { ffi::PyTuple_GET_ITEM(inner_tuple.as_ptr(), written as _) };
                    let before = self.buf.len();
                    if written > 0 {
                        write_delimiter(&mut self.buf, &self.delim);
                    }
                    if !unsafe {
                        write_builtin_cell(py, &mut self.buf, value, &mut ibuf, &mut self.floats)?
                    } {
                        self.buf.truncate(before);
                        break;
                    }
                    written += 1;
                }
                for c in written..n {
                    if c > 0 {
                        write_delimiter(&mut self.buf, &self.delim);
                    }
                    let item = inner_tuple.get_item(c)?;
                    unsafe {
                        write_py_cell_default(
                            py,
                            &mut self.buf,
                            item.as_ptr(),
                            &mut ibuf,
                            &mut self.floats,
                        )?;
                    }
                }
            } else if !is_raw_bytes_like(&row_obj)
                && !is_mapping(&row_obj)
                && let Ok(inner_seq) = row_obj.cast::<PySequence>()
            {
                let n = inner_seq.len()?;
                for c in 0..n {
                    if c >= inner_seq.len()? {
                        break;
                    }
                    if c > 0 {
                        write_delimiter(&mut self.buf, &self.delim);
                    }
                    let item = inner_seq.get_item(c)?;
                    unsafe {
                        write_py_cell_default(
                            py,
                            &mut self.buf,
                            item.as_ptr(),
                            &mut ibuf,
                            &mut self.floats,
                        )?;
                    }
                }
            } else {
                return Err(PyTypeError::new_err("Incompatible format!"));
            }
        }
        Ok(())
    }

    fn finish_buf(&self, py: Python<'_>) -> PyResult<Option<Py<PyAny>>> {
        if self.buf.is_empty() {
            return Ok(None);
        }
        if self.as_bytes {
            Ok(Some(vec_to_py_bytes(py, &self.buf)?))
        } else {
            let ptr = unsafe { new_py_str(py, &self.buf)? };
            Ok(Some(unsafe { py_from_owned_ptr(py, ptr) }))
        }
    }

    fn try_parallel_slice(
        &self,
        py: Python<'_>,
        slice_ptrs: &[parallel::Object],
        first: bool,
    ) -> PyResult<Option<Py<PyAny>>> {
        if slice_ptrs.len() < parallel::MIN_PARALLEL_ROWS
            || !self.delim.is_ascii()
            || !self.nl.is_ascii()
            || (self.is_dict_mode && !self.can_parallel_dict)
        {
            return Ok(None);
        }
        let caps = parallel::verify_abi(py);
        if !caps.supported {
            return Ok(None);
        }
        let key_ptrs: Vec<parallel::Object> = if self.is_dict_mode {
            self.lookup_keys.iter().map(Py::as_ptr).collect()
        } else {
            Vec::new()
        };
        let header_keys = if first && self.should_emit_header {
            self.resolved_keys.as_deref().filter(|ks| {
                !ks.is_empty() || matches!(self.header_mode, EncodeHeader::Explicit(_))
            })
        } else {
            None
        };
        let frozendict_type = if caps.frozendict_supported {
            self.builtin_frozendict
                .as_ref()
                .map(|t| t.as_ptr().cast::<ffi::PyTypeObject>())
        } else {
            None
        };
        parallel::try_encode_slice_parallel(
            py,
            slice_ptrs,
            self.is_dict_mode.then_some(key_ptrs.as_slice()),
            header_keys,
            frozendict_type,
            &self.delim,
            &self.nl,
            !first,
            self.as_bytes,
        )
    }

    fn next_chunk(&mut self, py: Python<'_>) -> PyResult<Option<Py<PyAny>>> {
        loop {
            match &mut self.source {
                StreamSource::Done => return Ok(None),
                StreamSource::Columnar {
                    cols,
                    keys,
                    explicit_header,
                    should_emit_header,
                    cursor,
                    row_count,
                } => {
                    let start = *cursor;
                    let total = *row_count;
                    if start >= total {
                        self.source = StreamSource::Done;
                        return Ok(None);
                    }
                    let end = (start + self.batch_size).min(total);
                    *cursor = end;
                    let first = start == 0;
                    let header_keys =
                        if first && *should_emit_header && (!keys.is_empty() || *explicit_header) {
                            Some(keys.as_slice())
                        } else {
                            None
                        };
                    if end - start >= parallel::MIN_PARALLEL_ROWS
                        && let Some(res) = parallel::try_encode_columnar_range_parallel(
                            py,
                            cols,
                            header_keys,
                            start,
                            end,
                            &self.delim,
                            &self.nl,
                            self.as_bytes,
                            !first,
                        )?
                    {
                        if *cursor >= total {
                            self.source = StreamSource::Done;
                        }
                        return Ok(Some(res));
                    }
                    let mut ibuf = itoa::Buffer::new();
                    self.buf.clear();
                    if !first {
                        self.buf.extend_from_slice(&self.nl);
                    }
                    if let Some(ks) = header_keys {
                        write_header_row(
                            &mut self.buf,
                            ks.iter().map(String::as_bytes),
                            &self.delim,
                        );
                        self.buf.extend_from_slice(&self.nl);
                    }
                    // Borrow columns once per batch (zero-copy PyBuffer for array.array).
                    enum BatchCol<'py> {
                        Empty,
                        I64(pyo3::buffer::PyBuffer<i64>, usize),
                        F64(pyo3::buffer::PyBuffer<f64>, usize),
                        List(Bound<'py, PyList>),
                        Tuple(Bound<'py, PyTuple>),
                        Seq(Bound<'py, PySequence>),
                    }
                    let mut bcols = Vec::with_capacity(cols.len());
                    for col_opt in cols.iter() {
                        match col_opt {
                            None => bcols.push(BatchCol::Empty),
                            Some(col_py) => {
                                let obj = col_py.bind(py);
                                if let Ok(l) = obj.cast_exact::<PyList>() {
                                    bcols.push(BatchCol::List(l.clone()));
                                } else if let Ok(t) = obj.cast_exact::<PyTuple>() {
                                    bcols.push(BatchCol::Tuple(t.clone()));
                                } else if let Ok(buf) = pyo3::buffer::PyBuffer::<f64>::get(obj)
                                    && buf.dimensions() == 1
                                    && buf.is_c_contiguous()
                                    && buf.item_size() == 8
                                    && buf.format().to_str() == Ok("d")
                                {
                                    let len = buf.item_count();
                                    bcols.push(BatchCol::F64(buf, len));
                                } else if let Ok(buf) = pyo3::buffer::PyBuffer::<i64>::get(obj)
                                    && buf.dimensions() == 1
                                    && buf.is_c_contiguous()
                                    && buf.item_size() == 8
                                    && buf.format().to_str() == Ok("q")
                                {
                                    let len = buf.item_count();
                                    bcols.push(BatchCol::I64(buf, len));
                                } else if let Ok(s) = obj.cast::<PySequence>() {
                                    bcols.push(BatchCol::Seq(s.clone()));
                                } else {
                                    return Err(PyTypeError::new_err("Incompatible format!"));
                                }
                            }
                        }
                    }
                    for r in start..end {
                        if r > start {
                            self.buf.extend_from_slice(&self.nl);
                        }
                        for (c, bcol) in bcols.iter().enumerate() {
                            if c > 0 {
                                write_delimiter(&mut self.buf, &self.delim);
                            }
                            match bcol {
                                BatchCol::Empty => {}
                                BatchCol::I64(buf, len) => {
                                    if r < *len {
                                        let v = unsafe { *buf.buf_ptr().cast::<i64>().add(r) };
                                        write_i64(&mut self.buf, v, &mut ibuf);
                                    }
                                }
                                BatchCol::F64(buf, len) => {
                                    if r < *len {
                                        let v = unsafe { *buf.buf_ptr().cast::<f64>().add(r) };
                                        self.floats.write(py, &mut self.buf, v)?;
                                    }
                                }
                                BatchCol::List(list) => {
                                    let item = pyo3::sync::critical_section::with_critical_section(
                                        list,
                                        || (r < list.len()).then(|| list.get_item(r)).transpose(),
                                    )?;
                                    if let Some(it) = item {
                                        unsafe {
                                            write_py_cell_default(
                                                py,
                                                &mut self.buf,
                                                it.as_ptr(),
                                                &mut ibuf,
                                                &mut self.floats,
                                            )?;
                                        }
                                    }
                                }
                                BatchCol::Tuple(tuple) => {
                                    if r < tuple.len() {
                                        let it = tuple.get_item(r)?;
                                        unsafe {
                                            write_py_cell_default(
                                                py,
                                                &mut self.buf,
                                                it.as_ptr(),
                                                &mut ibuf,
                                                &mut self.floats,
                                            )?;
                                        }
                                    }
                                }
                                BatchCol::Seq(seq) => {
                                    if r < seq.len()? {
                                        let it = seq.get_item(r)?;
                                        unsafe {
                                            write_py_cell_default(
                                                py,
                                                &mut self.buf,
                                                it.as_ptr(),
                                                &mut ibuf,
                                                &mut self.floats,
                                            )?;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if *cursor >= total {
                        self.source = StreamSource::Done;
                    }
                    if let Some(obj) = self.finish_buf(py)? {
                        return Ok(Some(obj));
                    }
                    continue;
                }
                StreamSource::Sequence {
                    obj,
                    is_list,
                    cursor,
                    total,
                } => {
                    let start = *cursor;
                    let total_val = *total;
                    if start >= total_val {
                        self.source = StreamSource::Done;
                        return Ok(None);
                    }
                    let obj_ref = obj.clone_ref(py);
                    let is_list_val = *is_list;
                    let bound = obj_ref.bind(py);
                    let live_len = if is_list_val {
                        bound.cast_exact::<PyList>()?.len()
                    } else {
                        bound.cast_exact::<PyTuple>()?.len()
                    };
                    if start >= live_len {
                        self.source = StreamSource::Done;
                        return Ok(None);
                    }
                    let end = (start + self.batch_size).min(live_len);
                    let first = !self.initialized;
                    if first {
                        let row0 = if is_list_val {
                            bound.cast_exact::<PyList>()?.get_item(0)?
                        } else {
                            bound.cast_exact::<PyTuple>()?.get_item(0)?
                        };
                        self.init_from_first_row(py, &row0)?;
                    }

                    // Bounded-chunk parallel fast path.
                    if end - start >= parallel::MIN_PARALLEL_ROWS
                        && let Some(all_rows) =
                            (unsafe { parallel::read_sequence_direct(bound.as_ptr()) })
                        && end <= all_rows.len()
                        && let Some(res) =
                            self.try_parallel_slice(py, &all_rows[start..end], first)?
                    {
                        self.initialized = true;
                        if let StreamSource::Sequence { cursor, .. } = &mut self.source {
                            *cursor = end;
                            if end >= live_len {
                                self.source = StreamSource::Done;
                            }
                        }
                        return Ok(Some(res));
                    }

                    let count = end - start;
                    self.encode_batch_seq_into_buf(
                        py,
                        first,
                        |i| {
                            if is_list_val {
                                bound.cast_exact::<PyList>()?.get_item(start + i)
                            } else {
                                bound.cast_exact::<PyTuple>()?.get_item(start + i)
                            }
                        },
                        count,
                    )?;
                    self.initialized = true;
                    if let StreamSource::Sequence { cursor, .. } = &mut self.source {
                        *cursor = end;
                        if end >= live_len {
                            self.source = StreamSource::Done;
                        }
                    }
                    if let Some(res) = self.finish_buf(py)? {
                        return Ok(Some(res));
                    }
                    continue;
                }
                StreamSource::Iterator { iter } => {
                    let iter_ref = iter.clone_ref(py);
                    let iter_ptr = iter_ref.as_ptr();
                    self.row_batch.clear();
                    self.row_batch.reserve(self.batch_size);
                    let mut exhausted = false;
                    for _ in 0..self.batch_size {
                        let next_ptr = unsafe { ffi::PyIter_Next(iter_ptr) };
                        if next_ptr.is_null() {
                            if !unsafe { ffi::PyErr_Occurred() }.is_null() {
                                self.row_batch.clear();
                                return Err(PyErr::fetch(py));
                            }
                            exhausted = true;
                            break;
                        }
                        self.row_batch
                            .push(unsafe { py_from_owned_ptr(py, next_ptr) });
                    }
                    if self.row_batch.is_empty() {
                        self.source = StreamSource::Done;
                        return Ok(None);
                    }
                    let first = !self.initialized;
                    if first {
                        let row0 = self.row_batch[0].clone_ref(py);
                        self.init_from_first_row(py, row0.bind(py))?;
                    }
                    if self.row_batch.len() >= parallel::MIN_PARALLEL_ROWS {
                        let ptrs: Vec<parallel::Object> =
                            self.row_batch.iter().map(Py::as_ptr).collect();
                        if let Some(res) = self.try_parallel_slice(py, &ptrs, first)? {
                            self.row_batch.clear();
                            self.initialized = true;
                            if exhausted {
                                self.source = StreamSource::Done;
                            }
                            return Ok(Some(res));
                        }
                    }
                    let batch = std::mem::take(&mut self.row_batch);
                    let count = batch.len();
                    let enc_res = self.encode_batch_seq_into_buf(
                        py,
                        first,
                        |i| Ok(batch[i].bind(py).clone()),
                        count,
                    );
                    self.row_batch = batch;
                    self.row_batch.clear();
                    enc_res?;
                    self.initialized = true;
                    if exhausted {
                        self.source = StreamSource::Done;
                    }
                    if let Some(res) = self.finish_buf(py)? {
                        return Ok(Some(res));
                    }
                    continue;
                }
            }
        }
    }
}

fn columnar_len(obj: &Bound<'_, PyAny>) -> PyResult<usize> {
    if let Ok(l) = obj.cast_exact::<PyList>() {
        return Ok(l.len());
    }
    if let Ok(t) = obj.cast_exact::<PyTuple>() {
        return Ok(t.len());
    }
    if let Ok(buf) = pyo3::buffer::PyBuffer::<f64>::get(obj)
        && buf.dimensions() == 1
        && buf.is_c_contiguous()
        && buf.item_size() == 8
        && buf.format().to_str() == Ok("d")
    {
        return Ok(buf.item_count());
    }
    if let Ok(buf) = pyo3::buffer::PyBuffer::<i64>::get(obj)
        && buf.dimensions() == 1
        && buf.is_c_contiguous()
        && buf.item_size() == 8
        && buf.format().to_str() == Ok("q")
    {
        return Ok(buf.item_count());
    }
    if let Ok(s) = obj.cast::<PySequence>() {
        return s.len();
    }
    Err(PyTypeError::new_err("Incompatible format!"))
}

#[pyclass]
pub struct StreamEncoder {
    state: Mutex<StreamEncoderState>,
}

#[pymethods]
impl StreamEncoder {
    #[new]
    #[pyo3(signature = (rows, *, delimiter=None, newline=None, header=None, batch_size=1024, as_bytes=false))]
    fn new(
        py: Python<'_>,
        rows: &Bound<'_, PyAny>,
        delimiter: Option<&str>,
        newline: Option<&str>,
        header: Option<&Bound<'_, PyAny>>,
        batch_size: usize,
        as_bytes: bool,
    ) -> PyResult<Self> {
        let state = StreamEncoderState::new(
            py,
            rows,
            resolve_sep(delimiter, ","),
            resolve_sep(newline, "\r\n"),
            header,
            batch_size,
            as_bytes,
        )?;
        Ok(Self {
            state: Mutex::new(state),
        })
    }

    fn __iter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    fn __next__(&self, py: Python<'_>) -> PyResult<Option<Py<PyAny>>> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| PyValueError::new_err("StreamEncoder lock poisoned"))?;
        guard.next_chunk(py)
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        let Ok(guard) = self.state.try_lock() else {
            return Ok(());
        };
        match &guard.source {
            StreamSource::Done => {}
            StreamSource::Sequence { obj, .. } => visit.call(obj)?,
            StreamSource::Iterator { iter } => visit.call(iter)?,
            StreamSource::Columnar { cols, .. } => {
                for c in cols.iter().flatten() {
                    visit.call(c)?;
                }
            }
        }
        if let Some(ref fd) = guard.builtin_frozendict {
            visit.call(fd)?;
        }
        for k in &guard.lookup_keys {
            visit.call(k)?;
        }
        for r in &guard.row_batch {
            visit.call(r)?;
        }
        Ok(())
    }

    fn __clear__(&self) {
        if let Ok(mut guard) = self.state.try_lock() {
            guard.source = StreamSource::Done;
            guard.builtin_frozendict = None;
            guard.lookup_keys.clear();
            guard.row_batch.clear();
        }
    }
}

#[pyfunction]
#[pyo3(signature = (rows, path, *, delimiter=None, newline=None, header=None, batch_size=1024))]
pub fn dump_stream_path_py(
    py: Python<'_>,
    rows: &Bound<'_, PyAny>,
    path: &str,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    batch_size: usize,
) -> PyResult<()> {
    if batch_size == 0 {
        return Err(PyValueError::new_err(
            "batch_size must be a positive integer",
        ));
    }
    let delim = resolve_sep(delimiter, ",");
    let nl = resolve_sep(newline, "\r\n");
    if parallel::try_dump_path_parallel(py, rows, path, delim, nl, header, None, None)? {
        return Ok(());
    }
    let mut state = StreamEncoderState::new(py, rows, delim, nl, header, batch_size, true)?;
    let mut writer = BufWriter::with_capacity(256 * 1024, File::create(path)?);
    while let Some(chunk_py) = state.next_chunk(py)? {
        let bytes = chunk_py.bind(py).cast::<PyBytes>()?.as_bytes();
        // Copy or write directly under detach; for small batches write_all is fast.
        let slice_len = bytes.len();
        if slice_len > 0 {
            let owned = bytes.to_vec();
            py.detach(|| writer.write_all(&owned))?;
        }
    }
    py.detach(|| writer.flush())?;
    Ok(())
}

#[pyfunction]
#[pyo3(signature = (batch, *, delimiter=None, newline=None, header=None, cast=None, emit_header=None, prepend_newline=false, explicit_keys=None, as_bytes=false, layout=None))]
#[allow(clippy::too_many_arguments)]
pub fn encode_batch_py(
    py: Python<'_>,
    batch: &Bound<'_, PyAny>,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    emit_header: Option<bool>,
    prepend_newline: bool,
    explicit_keys: Option<Vec<String>>,
    as_bytes: bool,
    layout: Option<&str>,
) -> PyResult<(Py<PyAny>, Option<Vec<String>>)> {
    let newline = resolve_sep(newline, "\r\n");
    let (mut out, keys, total_rows) = encode_rows_or_columnar(
        py,
        batch,
        resolve_sep(delimiter, ","),
        newline,
        header,
        cast,
        emit_header,
        explicit_keys.as_deref(),
        layout,
    )?;
    if prepend_newline && total_rows > 0 {
        let nl = newline.as_bytes();
        let mut prefixed = Vec::with_capacity(nl.len() + out.len());
        prefixed.extend_from_slice(nl);
        prefixed.extend_from_slice(&out);
        out = prefixed;
    }

    let obj = if as_bytes {
        vec_to_py_bytes(py, &out)?
    } else {
        let ptr = unsafe { new_py_str(py, &out)? };
        unsafe { py_from_owned_ptr(py, ptr) }
    };
    Ok((obj, keys))
}
