use std::ffi::c_char;
use std::ptr;

use pyo3::ffi;
use pyo3::prelude::*;

use crate::core::encode::{FloatEncoder, write_header_row, write_i64, write_quoted_bytes};
use crate::py_util::{new_py_str, new_py_str_hashed, py_from_owned_ptr, py_str_as_bytes};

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

fn parse_encode_header(header_obj: Option<&Bound<'_, PyAny>>) -> PyResult<EncodeHeader> {
    match header_obj {
        None => Ok(EncodeHeader::Auto),
        Some(obj) if obj.is_none() => Ok(EncodeHeader::Auto),
        Some(obj) => {
            if obj.is_instance_of::<pyo3::types::PyBool>() {
                Ok(EncodeHeader::Bool(obj.extract::<bool>()?))
            } else if let Ok(seq) = obj.cast::<pyo3::types::PySequence>() {
                if obj.is_instance_of::<pyo3::types::PyString>()
                    || obj.is_instance_of::<pyo3::types::PyBytes>()
                {
                    return Err(pyo3::exceptions::PyTypeError::new_err(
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
                Err(pyo3::exceptions::PyTypeError::new_err(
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
    if obj.is_none() || obj.is_instance_of::<pyo3::types::PyBool>() {
        return Ok(None);
    }
    if let Ok(seq) = obj.cast::<pyo3::types::PySequence>() {
        if obj.is_instance_of::<pyo3::types::PyString>()
            || obj.is_instance_of::<pyo3::types::PyBytes>()
        {
            return Err(pyo3::exceptions::PyTypeError::new_err(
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
                        return Err(pyo3::exceptions::PyValueError::new_err(format!(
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
    Err(pyo3::exceptions::PyTypeError::new_err(
        "cast must be a bool or sequence of cast specs",
    ))
}

// A true return means no code on the Python side could have mutated the row.
// On false, the normal encoder takes fresh references before running conversions.
#[inline]
fn write_delimiter(out: &mut Vec<u8>, delimiter: &[u8]) {
    if let [byte] = delimiter {
        out.push(*byte);
    } else {
        out.extend_from_slice(delimiter);
    }
}

#[inline]
unsafe fn write_builtin_cell(
    out: &mut Vec<u8>,
    ptr: *mut ffi::PyObject,
    ibuf: &mut itoa::Buffer,
    floats: &mut FloatEncoder,
) -> bool {
    unsafe {
        if ptr.is_null() || ptr == ffi::Py_None() {
            return true;
        }
        if ffi::PyUnicode_CheckExact(ptr) != 0 {
            let mut len = 0;
            let utf8 = ffi::PyUnicode_AsUTF8AndSize(ptr, &mut len);
            if utf8.is_null() {
                ffi::PyErr_Clear();
                return false;
            }
            write_quoted_bytes(out, std::slice::from_raw_parts(utf8.cast(), len as usize));
        } else if ffi::PyLong_CheckExact(ptr) != 0 {
            let mut overflow = 0;
            let n = ffi::PyLong_AsLongLongAndOverflow(ptr, &mut overflow);
            if overflow != 0 {
                return false;
            }
            write_i64(out, n, ibuf);
        } else if ffi::PyFloat_CheckExact(ptr) != 0 {
            floats.write(out, ffi::PyFloat_AS_DOUBLE(ptr));
        } else if ffi::PyBool_Check(ptr) != 0 {
            out.extend_from_slice(if ptr == ffi::Py_True() {
                b"true"
            } else {
                b"false"
            });
        } else {
            return false;
        }
        true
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
    if unsafe { write_builtin_cell(out, ptr, ibuf, floats) } {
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
        if let Ok(s) = obj.cast::<pyo3::types::PyString>() {
            let cow = py_str_as_bytes(s)?;
            write_quoted_bytes(out, cow.as_ref());
        } else if let Ok(v) = obj.extract::<i64>() {
            write_i64(out, v, ibuf);
        } else if let Ok(v) = obj.extract::<f64>() {
            floats.write(out, v);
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
                if obj.is_instance_of::<pyo3::types::PyBool>() {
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
                if let Ok(s) = res.cast::<pyo3::types::PyString>() {
                    let cow = py_str_as_bytes(s)?;
                    out.extend_from_slice(cow.as_ref());
                } else if res.is_instance_of::<pyo3::types::PyBool>() {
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

fn is_valid_columnar_vector(obj: &Bound<'_, PyAny>) -> bool {
    if obj.is_instance_of::<pyo3::types::PyString>()
        || obj.is_instance_of::<pyo3::types::PyBytes>()
        || obj.is_instance_of::<pyo3::types::PyByteArray>()
        || obj.is_instance_of::<pyo3::types::PyDict>()
    {
        return false;
    }
    obj.is_instance_of::<pyo3::types::PyList>()
        || obj.is_instance_of::<pyo3::types::PyTuple>()
        || pyo3::buffer::PyBuffer::<u8>::get(obj).is_ok()
        || pyo3::buffer::PyBuffer::<i64>::get(obj).is_ok()
        || pyo3::buffer::PyBuffer::<f64>::get(obj).is_ok()
        || obj.cast::<pyo3::types::PySequence>().is_ok()
}

enum ColumnVector<'py> {
    Empty,
    I64Slice(Vec<i64>),
    F64Slice(Vec<f64>),
    PyList(Bound<'py, pyo3::types::PyList>),
    PySeq(Bound<'py, pyo3::types::PySequence>),
}

impl<'py> ColumnVector<'py> {
    fn from_bound(obj: &Bound<'py, PyAny>) -> PyResult<Self> {
        if let Ok(list) = obj.cast::<pyo3::types::PyList>() {
            return Ok(ColumnVector::PyList(list.clone()));
        }
        if let Ok(buf) = pyo3::buffer::PyBuffer::<f64>::get(obj)
            && buf.is_c_contiguous()
            && buf.item_size() == 8
            && buf.format().to_str() == Ok("d")
            && let Ok(v) = buf.to_vec(obj.py())
        {
            return Ok(ColumnVector::F64Slice(v));
        }
        if let Ok(buf) = pyo3::buffer::PyBuffer::<i64>::get(obj)
            && buf.is_c_contiguous()
            && buf.item_size() == 8
            && buf.format().to_str() == Ok("q")
            && let Ok(v) = buf.to_vec(obj.py())
        {
            return Ok(ColumnVector::I64Slice(v));
        }
        if let Ok(seq) = obj.cast::<pyo3::types::PySequence>() {
            return Ok(ColumnVector::PySeq(seq.clone()));
        }
        Err(pyo3::exceptions::PyTypeError::new_err(
            "Incompatible format!",
        ))
    }

    fn len(&self) -> PyResult<usize> {
        match self {
            ColumnVector::Empty => Ok(0),
            ColumnVector::I64Slice(v) => Ok(v.len()),
            ColumnVector::F64Slice(v) => Ok(v.len()),
            ColumnVector::PyList(l) => Ok(l.len()),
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
                        return Ok(());
                    }
                    match cast {
                        None | Some(EncodeCast::Default) | Some(EncodeCast::Primitive) => {
                            floats.write(out, v[row]);
                            Ok(())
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
                    if row >= list.len() {
                        if let Some(c) = cast {
                            write_py_cell_cast(py, out, ffi::Py_None(), c, ibuf, floats)?;
                        }
                        return Ok(());
                    }
                    let ptr = ffi::PyList_GET_ITEM(list.as_ptr(), row as ffi::Py_ssize_t);
                    match cast {
                        None => write_py_cell_default(py, out, ptr, ibuf, floats),
                        Some(c) => write_py_cell_cast(py, out, ptr, c, ibuf, floats),
                    }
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
                    let ptr = item.as_ptr();
                    match cast {
                        None => write_py_cell_default(py, out, ptr, ibuf, floats),
                        Some(c) => write_py_cell_cast(py, out, ptr, c, ibuf, floats),
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn encode_rows_or_columnar(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delimiter: &str,
    newline: &str,
    header_opt: Option<&Bound<'_, PyAny>>,
    cast_opt: Option<&Bound<'_, PyAny>>,
    emit_header_flag: Option<bool>,
    explicit_keys: Option<&[String]>,
) -> PyResult<(Vec<u8>, Option<Vec<String>>, usize)> {
    let delim = delimiter.as_bytes();
    let nl = newline.as_bytes();
    let header_mode = parse_encode_header(header_opt)?;
    let casts = compile_encode_casts(cast_opt)?;
    let mut ibuf = itoa::Buffer::new();

    if let Ok(dict) = data.cast::<pyo3::types::PyDict>() {
        if dict.is_empty() {
            return Err(pyo3::exceptions::PyTypeError::new_err(
                "Incompatible format!",
            ));
        }
        for (_, v) in dict.iter() {
            if !is_valid_columnar_vector(&v) {
                return Err(pyo3::exceptions::PyTypeError::new_err(
                    "Incompatible format!",
                ));
            }
        }

        let keys: Vec<String> = match &header_mode {
            EncodeHeader::Explicit(names) => names
                .iter()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .collect(),
            _ => {
                let mut ks = Vec::with_capacity(dict.len());
                for (k, _) in dict.iter() {
                    ks.push(k.str()?.extract::<String>()?);
                }
                ks
            }
        };

        let mut cols = Vec::with_capacity(keys.len());
        let mut row_count = 0usize;
        for k in &keys {
            match dict.get_item(k)? {
                Some(v) => {
                    let cv = ColumnVector::from_bound(&v)?;
                    row_count = row_count.max(cv.len()?);
                    cols.push(cv);
                }
                None => cols.push(ColumnVector::Empty),
            }
        }
        if row_count == 0 && matches!(header_mode, EncodeHeader::Explicit(_)) {
            for (_, v) in dict.iter() {
                let cv = ColumnVector::from_bound(&v)?;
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

        let mut floats = FloatEncoder::new(row_count);
        let mut out = Vec::with_capacity(row_count * (keys.len().max(1) * 12));
        if should_emit_header
            && (!keys.is_empty() || matches!(header_mode, EncodeHeader::Explicit(_)))
        {
            let h_refs: Vec<&[u8]> = keys.iter().map(|s| s.as_bytes()).collect();
            write_header_row(&mut out, &h_refs, delim);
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
                let cast_spec = casts.as_ref().and_then(|cs| cs.get(c));
                unsafe { col_vec.write_cell(py, r, &mut out, cast_spec, &mut ibuf, &mut floats)? };
            }
        }
        return Ok((out, Some(keys), row_count));
    }

    if data.is_instance_of::<pyo3::types::PyString>()
        || data.is_instance_of::<pyo3::types::PyBytes>()
        || data.is_instance_of::<pyo3::types::PyByteArray>()
        || data.is_instance_of::<pyo3::types::PyMemoryView>()
    {
        return Err(pyo3::exceptions::PyTypeError::new_err(
            "Incompatible format!",
        ));
    }
    let seq = data
        .cast::<pyo3::types::PySequence>()
        .map_err(|_| pyo3::exceptions::PyTypeError::new_err("Incompatible format!"))?;
    let total_rows = seq.len()?;
    if total_rows == 0 {
        return Ok((Vec::new(), None, 0));
    }

    let first_row = seq.get_item(0)?;
    let is_dict_mode = first_row.is_instance_of::<pyo3::types::PyDict>();
    if !is_dict_mode
        && (first_row.is_instance_of::<pyo3::types::PyString>()
            || first_row.is_instance_of::<pyo3::types::PyBytes>()
            || first_row.cast::<pyo3::types::PySequence>().is_err())
    {
        return Err(pyo3::exceptions::PyTypeError::new_err(
            "Incompatible format!",
        ));
    }

    let mut lookup_keys = Vec::new();
    let resolved_keys: Option<Vec<String>> = if is_dict_mode {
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
            let d0 = first_row.cast::<pyo3::types::PyDict>()?;
            let mut ks = Vec::with_capacity(d0.len());
            lookup_keys.reserve(d0.len());
            for (key, _) in d0.iter() {
                let name = key.str()?.extract::<String>()?;
                // Rows produced by parse() share these exact key objects. Reusing them
                // lets CPython finish dictionary lookup with an identity comparison.
                lookup_keys.push(if key.is_exact_instance_of::<pyo3::types::PyString>() {
                    key.unbind()
                } else {
                    let ptr = unsafe { new_py_str_hashed(py, name.as_bytes())? };
                    unsafe { py_from_owned_ptr(py, ptr) }
                });
                ks.push(name);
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

    let mut floats = FloatEncoder::new(total_rows);
    let mut out = Vec::with_capacity(total_rows * 48);

    if should_emit_header
        && let Some(ref ks) = resolved_keys
        && (!ks.is_empty() || matches!(header_mode, EncodeHeader::Explicit(_)))
    {
        let h_refs: Vec<&[u8]> = ks.iter().map(|s| s.as_bytes()).collect();
        write_header_row(&mut out, &h_refs, delim);
        out.extend_from_slice(nl);
    }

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
        let is_list = data.is_instance_of::<pyo3::types::PyList>();
        for r in 0..total_rows {
            if r > 0 {
                out.extend_from_slice(nl);
            }
            let row_obj = if is_list {
                data.cast::<pyo3::types::PyList>()?.get_item(r)?
            } else {
                seq.get_item(r)?
            };
            let row_dict = row_obj
                .cast::<pyo3::types::PyDict>()
                .map_err(|_| pyo3::exceptions::PyTypeError::new_err("Incompatible format!"))?;

            let mut written = 0;
            if casts.is_none() {
                pyo3::sync::critical_section::with_critical_section(row_dict, || {
                    if row_dict.len() != lookup_keys.len() {
                        return;
                    }
                    ordered_values.clear();
                    let mut pos = 0;
                    for expected in &lookup_keys {
                        let mut key = ptr::null_mut();
                        let mut value = ptr::null_mut();
                        if unsafe {
                            ffi::PyDict_Next(row_dict.as_ptr(), &mut pos, &mut key, &mut value)
                        } == 0
                            || key != expected.as_ptr()
                        {
                            return;
                        }
                        ordered_values.push(value);
                    }
                    // All keys are identical to the exact lookup strings. A reordered,
                    // missing, or callback-capable key must use normal dict lookup.
                    for &value in &ordered_values {
                        let before = out.len();
                        if written > 0 {
                            write_delimiter(&mut out, delim);
                        }
                        if !unsafe { write_builtin_cell(&mut out, value, &mut ibuf, &mut floats) } {
                            // The fallback can replace later values, so resume by key.
                            out.truncate(before);
                            return;
                        }
                        written += 1;
                    }
                });
            }
            for (c, k_obj) in lookup_keys.iter().enumerate().skip(written) {
                if c > 0 {
                    write_delimiter(&mut out, delim);
                }
                let val_ptr =
                    unsafe { ffi::PyDict_GetItemWithError(row_dict.as_ptr(), k_obj.as_ptr()) };
                if val_ptr.is_null()
                    && let Some(err) = PyErr::take(py)
                {
                    return Err(err);
                }
                let cast_spec = casts.as_ref().and_then(|cs| cs.get(c));
                match cast_spec {
                    None => unsafe {
                        write_py_cell_default(py, &mut out, val_ptr, &mut ibuf, &mut floats)?
                    },
                    Some(cs) => unsafe {
                        write_py_cell_cast(py, &mut out, val_ptr, cs, &mut ibuf, &mut floats)?
                    },
                }
            }
        }
        return Ok((out, resolved_keys, total_rows));
    }

    let is_outer_list = data.is_instance_of::<pyo3::types::PyList>();
    for r in 0..total_rows {
        if r > 0 {
            out.extend_from_slice(nl);
        }
        let row_obj = if is_outer_list {
            data.cast::<pyo3::types::PyList>()?.get_item(r)?
        } else {
            seq.get_item(r)?
        };

        if let Ok(inner_list) = row_obj.cast::<pyo3::types::PyList>() {
            let (n, written) =
                pyo3::sync::critical_section::with_critical_section(inner_list, || {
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
                                write_builtin_cell(&mut out, value, &mut ibuf, &mut floats)
                            } {
                                out.truncate(before);
                                break;
                            }
                            written += 1;
                        }
                    }
                    (n, written)
                });
            // A user conversion can modify later cells. Resume with owned, checked references.
            for c in written..n {
                if c > 0 {
                    write_delimiter(&mut out, delim);
                }
                let item = inner_list.get_item(c)?;
                let ptr = item.as_ptr();
                let cast_spec = casts.as_ref().and_then(|cs| cs.get(c));
                match cast_spec {
                    None => unsafe {
                        write_py_cell_default(py, &mut out, ptr, &mut ibuf, &mut floats)?
                    },
                    Some(cs) => unsafe {
                        write_py_cell_cast(py, &mut out, ptr, cs, &mut ibuf, &mut floats)?
                    },
                }
            }
        } else if let Ok(inner_tuple) = row_obj.cast::<pyo3::types::PyTuple>() {
            let n = inner_tuple.len();
            for c in 0..n {
                if c > 0 {
                    write_delimiter(&mut out, delim);
                }
                let ptr =
                    unsafe { ffi::PyTuple_GET_ITEM(inner_tuple.as_ptr(), c as ffi::Py_ssize_t) };
                let cast_spec = casts.as_ref().and_then(|cs| cs.get(c));
                match cast_spec {
                    None => unsafe {
                        write_py_cell_default(py, &mut out, ptr, &mut ibuf, &mut floats)?
                    },
                    Some(cs) => unsafe {
                        write_py_cell_cast(py, &mut out, ptr, cs, &mut ibuf, &mut floats)?
                    },
                }
            }
        } else if let Ok(inner_seq) = row_obj.cast::<pyo3::types::PySequence>() {
            if row_obj.is_instance_of::<pyo3::types::PyString>()
                || row_obj.is_instance_of::<pyo3::types::PyBytes>()
            {
                return Err(pyo3::exceptions::PyTypeError::new_err(
                    "Incompatible format!",
                ));
            }
            let n = inner_seq.len()?;
            for c in 0..n {
                if c > 0 {
                    write_delimiter(&mut out, delim);
                }
                let item = inner_seq.get_item(c)?;
                let ptr = item.as_ptr();
                let cast_spec = casts.as_ref().and_then(|cs| cs.get(c));
                match cast_spec {
                    None => unsafe {
                        write_py_cell_default(py, &mut out, ptr, &mut ibuf, &mut floats)?
                    },
                    Some(cs) => unsafe {
                        write_py_cell_cast(py, &mut out, ptr, cs, &mut ibuf, &mut floats)?
                    },
                }
            }
        } else {
            return Err(pyo3::exceptions::PyTypeError::new_err(
                "Incompatible format!",
            ));
        }
    }

    Ok((out, resolved_keys, total_rows))
}

#[pyfunction]
#[pyo3(signature = (data, delimiter=",", newline="\r\n", header=None, cast=None))]
pub fn stringify_py(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delimiter: &str,
    newline: &str,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
) -> PyResult<Py<PyAny>> {
    let (out, _, _) =
        encode_rows_or_columnar(py, data, delimiter, newline, header, cast, None, None)?;
    let ptr = unsafe { new_py_str(py, &out)? };
    Ok(unsafe { py_from_owned_ptr(py, ptr) })
}

#[pyfunction]
#[pyo3(signature = (data, delimiter=",", newline="\r\n", header=None, cast=None))]
pub fn bytes_py(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    delimiter: &str,
    newline: &str,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
) -> PyResult<Py<PyAny>> {
    let (out, _, _) =
        encode_rows_or_columnar(py, data, delimiter, newline, header, cast, None, None)?;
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

#[pyfunction]
#[pyo3(signature = (batch, *, delimiter=",", newline="\r\n", header=None, cast=None, emit_header=None, prepend_newline=false, explicit_keys=None, as_bytes=false))]
#[allow(clippy::too_many_arguments)]
pub fn encode_batch_py(
    py: Python<'_>,
    batch: &Bound<'_, PyAny>,
    delimiter: &str,
    newline: &str,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    emit_header: Option<bool>,
    prepend_newline: bool,
    explicit_keys: Option<Vec<String>>,
    as_bytes: bool,
) -> PyResult<(Py<PyAny>, Option<Vec<String>>)> {
    let (mut out, keys, total_rows) = encode_rows_or_columnar(
        py,
        batch,
        delimiter,
        newline,
        header,
        cast,
        emit_header,
        explicit_keys.as_deref(),
    )?;
    if prepend_newline && total_rows > 0 {
        let nl = newline.as_bytes();
        let mut prefixed = Vec::with_capacity(nl.len() + out.len());
        prefixed.extend_from_slice(nl);
        prefixed.extend_from_slice(&out);
        out = prefixed;
    }

    let obj = if as_bytes {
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
        unsafe { py_from_owned_ptr(py, ptr) }
    } else {
        let ptr = unsafe { new_py_str(py, &out)? };
        unsafe { py_from_owned_ptr(py, ptr) }
    };
    Ok((obj, keys))
}
