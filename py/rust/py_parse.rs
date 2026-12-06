use std::collections::HashMap;
use std::ffi::c_char;

use pyo3::ffi;
use pyo3::prelude::*;

use crate::core::cast::{AutoCast, autocast_unquoted};
use crate::core::detect::{detect_delimiter, detect_newline, is_blank_ws, strip_bom};
use crate::core::encode::write_f64;
use crate::core::scanner::{Control, RowSink, parse_whole_bytes};
use crate::core::skip::skip_rows;
use crate::py_util::{
    CompiledCast, OwnedPyVec, apply_compiled_cast, cast_cell_with, compile_parse_casts,
    extract_buffer_bytes, new_field_str, new_py_bigint, new_py_bool, new_py_f64, new_py_i64,
    new_py_none, new_py_str, new_py_str_hashed, new_row_template, py_from_owned_ptr,
    py_str_as_bytes, set_list_item_unchecked,
};

mod columnar_chunks;
mod field_strings;
pub(crate) mod row_blocks;
mod worker_strings;

use field_strings::{StringColumnCache, field_bucket, sample_has_repeated_fields};

pub enum HeaderMode {
    None,
    Auto,
    Explicit(Vec<Vec<u8>>),
}

impl HeaderMode {
    pub fn has_header(&self) -> bool {
        !matches!(self, HeaderMode::None)
    }
}

pub struct ColumnProjection {
    pub names: Vec<Vec<u8>>,
    pub source_indices: Vec<Option<usize>>,
    pub keep_mask: Vec<bool>,
    pub max_source_index: Option<usize>,
}

impl ColumnProjection {
    pub fn from_headers(headers: &[Vec<u8>], requested: &[Vec<u8>]) -> Self {
        let mut idx_map: HashMap<&[u8], usize> = HashMap::with_capacity(headers.len());
        for (i, h) in headers.iter().enumerate() {
            // Match JS `headerIndex.set(headers[i], i)`: later duplicate wins.
            idx_map.insert(h.as_slice(), i);
        }

        let mut source_indices = Vec::with_capacity(requested.len());
        let mut keep_mask = vec![false; headers.len()];
        let mut max_source_index: Option<usize> = None;

        for name in requested {
            if let Some(&idx) = idx_map.get(name.as_slice()) {
                source_indices.push(Some(idx));
                keep_mask[idx] = true;
                max_source_index = Some(match max_source_index {
                    Some(cur) => cur.max(idx),
                    None => idx,
                });
            } else {
                source_indices.push(None);
            }
        }

        Self {
            names: requested.to_vec(),
            source_indices,
            keep_mask,
            max_source_index,
        }
    }
}

pub fn parse_header_mode(header_obj: Option<&Bound<'_, PyAny>>) -> PyResult<HeaderMode> {
    match header_obj {
        None => Ok(HeaderMode::Auto),
        Some(obj) => {
            if obj.is_instance_of::<pyo3::types::PyBool>() {
                if obj.extract::<bool>()? {
                    Ok(HeaderMode::Auto)
                } else {
                    Ok(HeaderMode::None)
                }
            } else if let Ok(seq) = obj.cast::<pyo3::types::PySequence>() {
                let len = seq.len()?;
                let mut names = Vec::with_capacity(len);
                for i in 0..len {
                    let s = seq.get_item(i)?.extract::<String>()?;
                    names.push(s.into_bytes());
                }
                Ok(HeaderMode::Explicit(names))
            } else {
                Err(pyo3::exceptions::PyTypeError::new_err(
                    "header must be a bool or sequence of strings",
                ))
            }
        }
    }
}

pub fn parse_columns_opt(columns_obj: Option<&Bound<'_, PyAny>>) -> PyResult<Option<Vec<Vec<u8>>>> {
    match columns_obj {
        None => Ok(None),
        Some(obj) if obj.is_none() => Ok(None),
        Some(obj) => {
            let seq = obj.cast::<pyo3::types::PySequence>().map_err(|_| {
                pyo3::exceptions::PyTypeError::new_err("columns must be a sequence of strings")
            })?;
            let len = seq.len()?;
            let mut out = Vec::with_capacity(len);
            for i in 0..len {
                let s = seq.get_item(i)?.extract::<String>()?;
                out.push(s.into_bytes());
            }
            Ok(Some(out))
        }
    }
}

/// Headerless text rows need no projection, casting, or dictionary construction.
struct RawRows<'py> {
    source_is_ascii: bool,
    py: Python<'py>,
    row: OwnedPyVec,
    rows: OwnedPyVec,
    limit: Option<usize>,
}

impl RowSink for RawRows<'_> {
    type Error = PyErr;

    fn need_header(&self) -> bool {
        false
    }
    fn keep_col(&self, _col: usize) -> bool {
        true
    }
    fn max_keep_col(&self) -> Option<usize> {
        None
    }
    fn begin_row(&mut self) -> PyResult<()> {
        Ok(())
    }

    #[inline]
    fn cell(&mut self, _col: usize, bytes: &[u8], _quoted: bool) -> PyResult<()> {
        self.row
            .push(unsafe { new_field_str(self.py, bytes, self.source_is_ascii)? });
        Ok(())
    }

    #[inline]
    fn end_row(&mut self, _cols_seen: usize) -> PyResult<Control> {
        self.rows
            .push(unsafe { self.row.drain_to_py_list(self.py)? }.into_ptr());
        Ok(if self.limit == Some(self.rows.items.len()) {
            Control::Stop
        } else {
            Control::Continue
        })
    }
}

/// Fast row-oriented `RowSink` building raw `*mut PyObject` dicts or lists directly via CPython C-API.
pub struct PyRowSink<'py, const CACHE: bool> {
    py: Python<'py>,
    string_columns: Vec<StringColumnCache>,
    has_header: bool,
    need_header: bool,
    cast_auto: bool,
    source_is_ascii: bool,
    compiled_casts: Option<Vec<CompiledCast>>,
    requested_columns: Option<Vec<Vec<u8>>>,
    limit: Option<usize>,

    headers: Vec<Vec<u8>>,
    header_keys: OwnedPyVec,
    projection: Option<ColumnProjection>,
    proj_keys: OwnedPyVec,

    // For array mode (`has_header == false`) or projected/custom dict mode:
    cur_cells: OwnedPyVec,
    // For direct unprojected dict mode:
    cur_dict: *mut ffi::PyObject,
    use_template: bool,
    dict_template: Option<Py<PyAny>>,

    pub rows: OwnedPyVec,
    emitted: usize,
}

impl<'py, const CACHE: bool> PyRowSink<'py, CACHE> {
    pub fn new(
        py: Python<'py>,
        header_mode: HeaderMode,
        cast_auto: bool,
        compiled_casts: Option<Vec<CompiledCast>>,
        requested_columns: Option<Vec<Vec<u8>>>,
        limit: Option<usize>,
        est_rows: usize,
    ) -> PyResult<Self> {
        let has_header = header_mode.has_header();
        let req_cols = if has_header { requested_columns } else { None };
        let mut sink = Self {
            py,
            string_columns: Vec::new(),
            has_header,
            need_header: matches!(header_mode, HeaderMode::Auto),
            cast_auto,
            source_is_ascii: false,
            compiled_casts,
            requested_columns: req_cols,
            limit,
            headers: Vec::new(),
            header_keys: OwnedPyVec::with_capacity(0),
            projection: None,
            proj_keys: OwnedPyVec::with_capacity(0),
            cur_cells: OwnedPyVec::with_capacity(16),
            cur_dict: std::ptr::null_mut(),
            use_template: est_rows > 16 && limit != Some(1),
            dict_template: None,
            rows: OwnedPyVec::with_capacity(est_rows),
            emitted: 0,
        };

        if let HeaderMode::Explicit(hdrs) = header_mode {
            sink.init_headers(hdrs)?;
        }
        Ok(sink)
    }

    pub fn init_headers(&mut self, hdrs: Vec<Vec<u8>>) -> PyResult<()> {
        let py = self.py;
        self.headers = hdrs;
        if let Some(ref req) = self.requested_columns {
            let proj = ColumnProjection::from_headers(&self.headers, req);
            let mut pkeys = OwnedPyVec::with_capacity(proj.names.len());
            for name in &proj.names {
                pkeys.push(unsafe { new_py_str_hashed(py, name)? });
            }
            self.proj_keys = pkeys;
            self.projection = Some(proj);
        } else {
            let mut hkeys = OwnedPyVec::with_capacity(self.headers.len());
            for name in &self.headers {
                hkeys.push(unsafe { new_py_str_hashed(py, name)? });
            }
            if self.use_template {
                self.dict_template =
                    Some(unsafe { new_row_template(py, hkeys.items.iter().copied())? });
            }
            self.header_keys = hkeys;
        }
        self.need_header = false;
        Ok(())
    }

    #[inline]
    pub fn take_all(&mut self) -> PyResult<Py<PyAny>> {
        unsafe { self.rows.drain_to_py_list(self.py) }
    }

    pub fn headers_snapshot(&self) -> Vec<Vec<u8>> {
        self.headers.clone()
    }

    #[inline]
    fn cast_cell(
        &mut self,
        col: usize,
        bytes: &[u8],
        quoted: bool,
    ) -> PyResult<*mut ffi::PyObject> {
        if let Some(ref casts) = self.compiled_casts {
            if let Some(c) = casts.get(col) {
                return unsafe { apply_compiled_cast(self.py, c, bytes) };
            }
            return unsafe { new_py_str(self.py, bytes) };
        }
        let py = self.py;
        unsafe {
            cast_cell_with(py, bytes, quoted, self.cast_auto, |value| {
                if CACHE && let Some(cache) = self.string_columns.get_mut(col) {
                    return cache.decode(py, value, self.source_is_ascii);
                }
                new_field_str(py, value, self.source_is_ascii)
            })
        }
    }
}

impl<const CACHE: bool> Drop for PyRowSink<'_, CACHE> {
    fn drop(&mut self) {
        if !self.cur_dict.is_null() {
            unsafe { ffi::Py_DECREF(self.cur_dict) };
            self.cur_dict = std::ptr::null_mut();
        }
    }
}

impl<'py, const CACHE: bool> RowSink for PyRowSink<'py, CACHE> {
    type Error = PyErr;

    #[inline(always)]
    fn need_header(&self) -> bool {
        self.need_header
    }

    #[inline(always)]
    fn keep_col(&self, col: usize) -> bool {
        if self.need_header {
            return true;
        }
        if let Some(ref proj) = self.projection {
            return *proj.keep_mask.get(col).unwrap_or(&false);
        }
        if self.has_header {
            return col < self.header_keys.items.len();
        }
        true
    }

    #[inline(always)]
    fn max_keep_col(&self) -> Option<usize> {
        if self.need_header {
            return None;
        }
        if let Some(ref proj) = self.projection {
            return proj.max_source_index;
        }
        if self.has_header {
            return if self.header_keys.items.is_empty() {
                None
            } else {
                Some(self.header_keys.items.len() - 1)
            };
        }
        None
    }

    #[inline(always)]
    fn begin_row(&mut self) -> PyResult<()> {
        if self.need_header {
            self.headers.clear();
            return Ok(());
        }
        if self.has_header && self.projection.is_none() {
            let d = match &self.dict_template {
                Some(template) => unsafe { ffi::PyDict_Copy(template.as_ptr()) },
                None => unsafe { ffi::PyDict_New() },
            };
            if d.is_null() {
                return Err(PyErr::fetch(self.py));
            }
            self.cur_dict = d;
        } else if let Some(ref proj) = self.projection {
            self.cur_cells.items.clear();
            // Pre-fill slots with null pointers up to headers len when needed.
            self.cur_cells
                .items
                .resize(self.headers.len(), std::ptr::null_mut());
            let _ = proj;
        } else {
            self.cur_cells.items.clear();
        }
        Ok(())
    }

    #[inline(always)]
    fn cell(&mut self, col: usize, bytes: &[u8], quoted: bool) -> PyResult<()> {
        if self.need_header {
            self.headers.push(bytes.to_vec());
            return Ok(());
        }
        let val = self.cast_cell(col, bytes, quoted)?;
        if !self.cur_dict.is_null() {
            let key = self.header_keys.items[col];
            let rc = unsafe { ffi::PyDict_SetItem(self.cur_dict, key, val) };
            unsafe { ffi::Py_DECREF(val) };
            if rc != 0 {
                return Err(PyErr::fetch(self.py));
            }
        } else if self.projection.is_some() {
            self.cur_cells.items[col] = val;
        } else {
            self.cur_cells.push(val);
        }
        Ok(())
    }

    #[inline(always)]
    fn end_row(&mut self, cols_seen: usize) -> PyResult<Control> {
        if self.need_header {
            let hdrs = std::mem::take(&mut self.headers);
            self.init_headers(hdrs)?;
            return Ok(Control::Continue);
        }

        if !self.cur_dict.is_null() {
            let ncols = self.header_keys.items.len();
            if cols_seen < ncols {
                let none = self.py.None();
                let none_ptr = none.as_ptr();
                for col in cols_seen..ncols {
                    let key = self.header_keys.items[col];
                    let rc = unsafe { ffi::PyDict_SetItem(self.cur_dict, key, none_ptr) };
                    if rc != 0 {
                        return Err(PyErr::fetch(self.py));
                    }
                }
            }
            let d = self.cur_dict;
            self.cur_dict = std::ptr::null_mut();
            self.rows.push(d);
        } else if let Some(ref proj) = self.projection {
            let d = unsafe { ffi::PyDict_New() };
            if d.is_null() {
                return Err(PyErr::fetch(self.py));
            }
            let none = self.py.None();
            let none_ptr = none.as_ptr();
            for (out_idx, src_opt) in proj.source_indices.iter().enumerate() {
                let key = self.proj_keys.items[out_idx];
                let val_ptr = match *src_opt {
                    Some(src_idx)
                        if src_idx < cols_seen && !self.cur_cells.items[src_idx].is_null() =>
                    {
                        self.cur_cells.items[src_idx]
                    }
                    _ => none_ptr,
                };
                let rc = unsafe { ffi::PyDict_SetItem(d, key, val_ptr) };
                if rc != 0 {
                    unsafe { ffi::Py_DECREF(d) };
                    return Err(PyErr::fetch(self.py));
                }
            }
            // Clear owned cell pointers in cur_cells.
            for ptr in &mut self.cur_cells.items {
                if !ptr.is_null() {
                    unsafe { ffi::Py_DECREF(*ptr) };
                    *ptr = std::ptr::null_mut();
                }
            }
            self.rows.push(d);
        } else {
            let len = self.cur_cells.items.len();
            let list = unsafe { ffi::PyList_New(len as ffi::Py_ssize_t) };
            if list.is_null() {
                return Err(PyErr::fetch(self.py));
            }
            for (i, ptr) in self.cur_cells.items.drain(..).enumerate() {
                unsafe { set_list_item_unchecked(list, i, ptr) };
            }
            self.rows.push(list);
        }

        if CACHE && self.emitted == 0 {
            self.string_columns
                .resize_with(cols_seen.min(128), StringColumnCache::probing);
        }
        self.emitted += 1;
        if let Some(lim) = self.limit
            && self.emitted >= lim
        {
            return Ok(Control::Stop);
        }
        Ok(Control::Continue)
    }
}

// ---------------------------------------------------------------------------
// Pure-Rust GIL-free Columnar Collector (`layout="columns"`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
enum ColVal {
    None,
    Int(i64),
    BigInt(Vec<u8>),
    Float(f64),
    Bool(bool),
    Str(Vec<u8>),
}

#[derive(Default)]
struct StringColumn {
    // A worker keeps owned bytes only for fields its encoding cannot represent.
    worker: Option<Box<worker_strings::WorkerStrings>>,
    bytes: Vec<u8>,
    // Each start is the previous nonmissing end. A missing cell stores usize::MAX;
    // a present empty string repeats the previous end.
    ends: Vec<usize>,
}

impl StringColumn {
    #[inline]
    fn push(&mut self, bytes: &[u8]) {
        if let Some(worker) = &mut self.worker
            && worker.push(bytes)
        {
            return;
        }
        self.bytes.extend_from_slice(bytes);
        self.ends.push(self.bytes.len());
    }

    fn push_none(&mut self) {
        if let Some(worker) = &mut self.worker {
            worker.push_none();
        } else {
            self.ends.push(usize::MAX);
        }
    }

    fn values(&self) -> impl Iterator<Item = Option<&[u8]>> {
        let mut start = 0;
        self.ends.iter().map(move |&end| {
            if end == usize::MAX {
                None
            } else {
                let bytes = &self.bytes[start..end];
                start = end;
                Some(bytes)
            }
        })
    }
}

enum ColStorage {
    Unset,
    AllNone(usize),
    Int(Vec<i64>),
    Float(Vec<f64>),
    Bool(Vec<u8>),
    Str(StringColumn),
    Mixed {
        items: Vec<ColVal>,
        has_str_or_bool: bool,
        has_num: bool,
        has_bool: bool,
    },
}

impl ColStorage {
    fn new_empty() -> Self {
        Self::Unset
    }

    fn promote_to_str(&mut self) {
        let old = std::mem::replace(self, Self::Unset);
        let mut strings = StringColumn::default();
        let mut ibuf = itoa::Buffer::new();
        let mut rbuf = ryu::Buffer::new();

        match old {
            ColStorage::Unset => {}
            ColStorage::AllNone(n) => {
                strings.ends.resize(n, usize::MAX);
            }
            ColStorage::Int(v) => {
                strings.ends.reserve(v.len() + 16);
                for x in v {
                    let s = ibuf.format(x).as_bytes();
                    strings.push(s);
                }
            }
            ColStorage::Float(v) => {
                strings.ends.reserve(v.len() + 16);
                for x in v {
                    let mut tmp = Vec::with_capacity(24);
                    write_f64(&mut tmp, x, &mut rbuf);
                    strings.push(&tmp);
                }
            }
            ColStorage::Bool(v) => {
                strings.ends.reserve(v.len() + 16);
                for b in v {
                    let s: &[u8] = if b != 0 { b"true" } else { b"false" };
                    strings.push(s);
                }
            }
            ColStorage::Str(existing) => {
                *self = ColStorage::Str(existing);
                return;
            }
            ColStorage::Mixed { items, .. } => {
                strings.ends.reserve(items.len() + 16);
                for item in items {
                    match item {
                        ColVal::None => strings.ends.push(usize::MAX),
                        ColVal::Int(x) => strings.push(ibuf.format(x).as_bytes()),
                        ColVal::BigInt(b) => strings.push(&b),
                        ColVal::Float(x) => {
                            let mut tmp = Vec::with_capacity(24);
                            write_f64(&mut tmp, x, &mut rbuf);
                            strings.push(&tmp);
                        }
                        ColVal::Bool(b) => {
                            let s: &[u8] = if b { b"true" } else { b"false" };
                            strings.push(s);
                        }
                        ColVal::Str(b) => strings.push(&b),
                    }
                }
            }
        }
        *self = ColStorage::Str(strings);
    }

    fn promote_to_mixed(&mut self) {
        let old = std::mem::replace(self, Self::Unset);
        let (items, has_str_or_bool, has_num, has_bool) = match old {
            ColStorage::Unset => (Vec::new(), false, false, false),
            ColStorage::AllNone(n) => (vec![ColVal::None; n], false, false, false),
            ColStorage::Int(v) => (v.into_iter().map(ColVal::Int).collect(), false, true, false),
            ColStorage::Float(v) => (
                v.into_iter().map(ColVal::Float).collect(),
                false,
                true,
                false,
            ),
            ColStorage::Bool(v) => (
                v.into_iter().map(|b| ColVal::Bool(b != 0)).collect(),
                true,
                false,
                true,
            ),
            ColStorage::Str(strings) => (
                strings
                    .values()
                    .map(|value| match value {
                        Some(bytes) => ColVal::Str(bytes.to_vec()),
                        None => ColVal::None,
                    })
                    .collect(),
                true,
                false,
                false,
            ),
            ColStorage::Mixed {
                items,
                has_str_or_bool,
                has_num,
                has_bool,
            } => (items, has_str_or_bool, has_num, has_bool),
        };
        *self = ColStorage::Mixed {
            items,
            has_str_or_bool,
            has_num,
            has_bool,
        };
    }

    #[inline]
    fn push_none(&mut self) {
        match self {
            ColStorage::Unset => *self = ColStorage::AllNone(1),
            ColStorage::AllNone(n) => *n += 1,
            ColStorage::Str(strings) => strings.push_none(),
            ColStorage::Mixed { items, .. } => items.push(ColVal::None),
            ColStorage::Int(_) | ColStorage::Float(_) | ColStorage::Bool(_) => {
                self.promote_to_mixed();
                if let ColStorage::Mixed { items, .. } = self {
                    items.push(ColVal::None);
                }
            }
        }
    }

    #[inline]
    fn push_raw_str(&mut self, bytes: &[u8]) {
        match self {
            ColStorage::Unset => {
                let mut strings = StringColumn {
                    worker: None,
                    bytes: Vec::with_capacity(bytes.len().max(64)),
                    ends: Vec::with_capacity(64),
                };
                strings.push(bytes);
                *self = ColStorage::Str(strings);
            }
            ColStorage::Str(strings) => {
                strings.push(bytes);
            }
            ColStorage::AllNone(_)
            | ColStorage::Int(_)
            | ColStorage::Float(_)
            | ColStorage::Bool(_)
            | ColStorage::Mixed { .. } => {
                self.promote_to_str();
                if let ColStorage::Str(strings) = self {
                    strings.push(bytes);
                }
            }
        }
    }

    #[inline]
    fn push_auto(&mut self, bytes: &[u8], quoted: bool) {
        // A string column keeps the original spelling of every subsequent field.
        if let ColStorage::Str(strings) = self {
            strings.push(bytes);
            return;
        }
        if quoted {
            self.push_raw_str(bytes);
            return;
        }
        match autocast_unquoted(bytes) {
            AutoCast::Empty => self.push_raw_str(b""),
            AutoCast::Str(b) => self.push_raw_str(b),
            AutoCast::Int(v) => match self {
                ColStorage::Unset => {
                    let mut vec = Vec::with_capacity(64);
                    vec.push(v);
                    *self = ColStorage::Int(vec);
                }
                ColStorage::Int(vec) => vec.push(v),
                ColStorage::Float(vec) => {
                    if v.unsigned_abs() <= 9_007_199_254_740_991 {
                        vec.push(v as f64);
                    } else {
                        self.promote_to_mixed();
                        if let ColStorage::Mixed { items, has_num, .. } = self {
                            *has_num = true;
                            items.push(ColVal::Int(v));
                        }
                    }
                }
                ColStorage::AllNone(_) => {
                    self.promote_to_mixed();
                    if let ColStorage::Mixed { items, has_num, .. } = self {
                        *has_num = true;
                        items.push(ColVal::Int(v));
                    }
                }
                ColStorage::Bool(_) | ColStorage::Str(_) => {
                    self.promote_to_str();
                    self.push_raw_str(bytes);
                }
                ColStorage::Mixed {
                    items,
                    has_str_or_bool,
                    has_num,
                    ..
                } => {
                    if *has_str_or_bool {
                        self.promote_to_str();
                        self.push_raw_str(bytes);
                    } else {
                        *has_num = true;
                        items.push(ColVal::Int(v));
                    }
                }
            },
            AutoCast::BigInt(b) => match self {
                ColStorage::Unset
                | ColStorage::AllNone(_)
                | ColStorage::Int(_)
                | ColStorage::Float(_) => {
                    self.promote_to_mixed();
                    if let ColStorage::Mixed { items, has_num, .. } = self {
                        *has_num = true;
                        items.push(ColVal::BigInt(b.to_vec()));
                    }
                }
                ColStorage::Bool(_) | ColStorage::Str(_) => {
                    self.promote_to_str();
                    self.push_raw_str(b);
                }
                ColStorage::Mixed {
                    items,
                    has_str_or_bool,
                    has_num,
                    ..
                } => {
                    if *has_str_or_bool {
                        self.promote_to_str();
                        self.push_raw_str(b);
                    } else {
                        *has_num = true;
                        items.push(ColVal::BigInt(b.to_vec()));
                    }
                }
            },
            AutoCast::Float(v) => match self {
                ColStorage::Unset => {
                    let mut vec = Vec::with_capacity(64);
                    vec.push(v);
                    *self = ColStorage::Float(vec);
                }
                ColStorage::Float(vec) => vec.push(v),
                ColStorage::Int(vec) => {
                    let all_safe = vec
                        .iter()
                        .all(|&x| x.unsigned_abs() <= 9_007_199_254_740_991);
                    if all_safe {
                        let mut fvec: Vec<f64> = vec.iter().map(|&x| x as f64).collect();
                        fvec.push(v);
                        *self = ColStorage::Float(fvec);
                    } else {
                        self.promote_to_mixed();
                        if let ColStorage::Mixed { items, has_num, .. } = self {
                            *has_num = true;
                            items.push(ColVal::Float(v));
                        }
                    }
                }
                ColStorage::AllNone(_) => {
                    self.promote_to_mixed();
                    if let ColStorage::Mixed { items, has_num, .. } = self {
                        *has_num = true;
                        items.push(ColVal::Float(v));
                    }
                }
                ColStorage::Bool(_) | ColStorage::Str(_) => {
                    self.promote_to_str();
                    self.push_raw_str(bytes);
                }
                ColStorage::Mixed {
                    items,
                    has_str_or_bool,
                    has_num,
                    ..
                } => {
                    if *has_str_or_bool {
                        self.promote_to_str();
                        self.push_raw_str(bytes);
                    } else {
                        *has_num = true;
                        items.push(ColVal::Float(v));
                    }
                }
            },
            AutoCast::Bool(b) => match self {
                ColStorage::Unset => {
                    let mut vec = Vec::with_capacity(64);
                    vec.push(u8::from(b));
                    *self = ColStorage::Bool(vec);
                }
                ColStorage::Bool(vec) => vec.push(u8::from(b)),
                ColStorage::AllNone(_) => {
                    self.promote_to_mixed();
                    if let ColStorage::Mixed {
                        items,
                        has_str_or_bool,
                        has_bool,
                        ..
                    } = self
                    {
                        *has_str_or_bool = true;
                        *has_bool = true;
                        items.push(ColVal::Bool(b));
                    }
                }
                ColStorage::Int(_) | ColStorage::Float(_) | ColStorage::Str(_) => {
                    self.promote_to_str();
                    self.push_raw_str(bytes);
                }
                ColStorage::Mixed {
                    items,
                    has_str_or_bool,
                    has_num,
                    has_bool,
                } => {
                    if *has_num || (*has_str_or_bool && !*has_bool) {
                        self.promote_to_str();
                        self.push_raw_str(bytes);
                    } else {
                        *has_str_or_bool = true;
                        *has_bool = true;
                        items.push(ColVal::Bool(b));
                    }
                }
            },
        }
    }

    fn into_py_object(
        self,
        py: Python<'_>,
        parts: &mut [std::vec::IntoIter<Self>],
        source: &[u8],
    ) -> PyResult<*mut ffi::PyObject> {
        match self {
            ColStorage::Unset => Ok(unsafe { ffi::PyList_New(0) }),
            ColStorage::AllNone(n) => {
                let list = unsafe { ffi::PyList_New(n as ffi::Py_ssize_t) };
                if list.is_null() {
                    return Err(PyErr::fetch(py));
                }
                for i in 0..n {
                    unsafe { set_list_item_unchecked(list, i, new_py_none(py)) };
                }
                Ok(list)
            }
            ColStorage::Int(_)
            | ColStorage::Float(_)
            | ColStorage::Bool(_)
            | ColStorage::Str(_) => self.finish_uniform(py, parts, source),
            ColStorage::Mixed { items, .. } => {
                let list = unsafe { ffi::PyList_New(items.len() as ffi::Py_ssize_t) };
                if list.is_null() {
                    return Err(PyErr::fetch(py));
                }
                for (i, item) in items.into_iter().enumerate() {
                    let res = match item {
                        ColVal::None => Ok(new_py_none(py)),
                        ColVal::Int(v) => unsafe { new_py_i64(py, v) },
                        ColVal::BigInt(b) => unsafe { new_py_bigint(py, &b) },
                        ColVal::Float(v) => unsafe { new_py_f64(py, v) },
                        ColVal::Bool(b) => Ok(unsafe { new_py_bool(b) }),
                        ColVal::Str(b) => unsafe { new_py_str(py, &b) },
                    };
                    match res {
                        Ok(o) => unsafe { set_list_item_unchecked(list, i, o) },
                        Err(e) => {
                            unsafe { ffi::Py_DECREF(list) };
                            return Err(e);
                        }
                    }
                }
                Ok(list)
            }
        }
    }
}

pub struct ColumnarSink {
    has_header: bool,
    need_header: bool,
    cast_auto: bool,
    requested_columns: Option<Vec<Vec<u8>>>,
    limit: Option<usize>,

    headers: Vec<Vec<u8>>,
    names: Vec<Vec<u8>>,
    projection: Option<ColumnProjection>,
    cols: Vec<ColStorage>,
    row_count: usize,
    row_scratch: Vec<Option<(Vec<u8>, bool)>>,
    parts: Vec<Vec<ColStorage>>,
    open_quote_at_eof: bool,
}

impl ColumnarSink {
    pub fn new(
        header_mode: HeaderMode,
        cast_auto: bool,
        requested_columns: Option<Vec<Vec<u8>>>,
        limit: Option<usize>,
    ) -> Self {
        let has_header = header_mode.has_header();
        let req_cols = if has_header { requested_columns } else { None };
        let mut s = Self {
            has_header,
            need_header: matches!(header_mode, HeaderMode::Auto),
            cast_auto,
            requested_columns: req_cols,
            limit,
            headers: Vec::new(),
            names: Vec::new(),
            projection: None,
            cols: Vec::new(),
            row_count: 0,
            row_scratch: Vec::new(),
            parts: Vec::new(),
            open_quote_at_eof: false,
        };
        if let HeaderMode::Explicit(hdrs) = header_mode {
            s.init_headers(hdrs);
        }
        s
    }

    fn init_headers(&mut self, hdrs: Vec<Vec<u8>>) {
        self.headers = hdrs;
        if let Some(ref req) = self.requested_columns {
            let proj = ColumnProjection::from_headers(&self.headers, req);
            self.names = proj.names.clone();
            self.cols = (0..self.names.len())
                .map(|_| ColStorage::new_empty())
                .collect();
            self.projection = Some(proj);
        } else {
            self.names = self.headers.clone();
            self.cols = (0..self.names.len())
                .map(|_| ColStorage::new_empty())
                .collect();
        }
        self.need_header = false;
    }

    pub fn finish(self, py: Python<'_>, source: &[u8]) -> PyResult<Py<PyAny>> {
        if !self.has_header {
            let list = unsafe { ffi::PyList_New(self.cols.len() as ffi::Py_ssize_t) };
            if list.is_null() {
                return Err(PyErr::fetch(py));
            }
            for (i, col) in self.cols.into_iter().enumerate() {
                let obj = match col.into_py_object(py, &mut [], source) {
                    Ok(o) => o,
                    Err(e) => {
                        unsafe { ffi::Py_DECREF(list) };
                        return Err(e);
                    }
                };
                unsafe { set_list_item_unchecked(list, i, obj) };
            }
            return Ok(unsafe { py_from_owned_ptr(py, list) });
        }

        let dict = unsafe { ffi::PyDict_New() };
        if dict.is_null() {
            return Err(PyErr::fetch(py));
        }
        let mut parts: Vec<_> = self.parts.into_iter().map(Vec::into_iter).collect();
        for (name, col) in self.names.into_iter().zip(self.cols) {
            let k = match unsafe { new_py_str(py, &name) } {
                Ok(k) => k,
                Err(e) => {
                    unsafe { ffi::Py_DECREF(dict) };
                    return Err(e);
                }
            };
            let v = match col.into_py_object(py, &mut parts, source) {
                Ok(v) => v,
                Err(e) => {
                    unsafe {
                        ffi::Py_DECREF(k);
                        ffi::Py_DECREF(dict);
                    }
                    return Err(e);
                }
            };
            let rc = unsafe { ffi::PyDict_SetItem(dict, k, v) };
            unsafe {
                ffi::Py_DECREF(k);
                ffi::Py_DECREF(v);
            }
            if rc != 0 {
                unsafe { ffi::Py_DECREF(dict) };
                return Err(PyErr::fetch(py));
            }
        }
        Ok(unsafe { py_from_owned_ptr(py, dict) })
    }
}

impl RowSink for ColumnarSink {
    type Error = ();

    fn unclosed_quote(&mut self) {
        self.open_quote_at_eof = true;
    }

    #[inline(always)]
    fn need_header(&self) -> bool {
        self.need_header
    }

    #[inline(always)]
    fn keep_col(&self, col: usize) -> bool {
        if self.need_header {
            return true;
        }
        if let Some(ref proj) = self.projection {
            return *proj.keep_mask.get(col).unwrap_or(&false);
        }
        if self.has_header {
            return col < self.cols.len();
        }
        true
    }

    #[inline(always)]
    fn max_keep_col(&self) -> Option<usize> {
        if self.need_header {
            return None;
        }
        if let Some(ref proj) = self.projection {
            return proj.max_source_index;
        }
        if self.has_header {
            return if self.cols.is_empty() {
                None
            } else {
                Some(self.cols.len() - 1)
            };
        }
        None
    }

    #[inline(always)]
    fn begin_row(&mut self) -> Result<(), ()> {
        if self.need_header {
            self.headers.clear();
        } else if self.projection.is_some() {
            self.row_scratch.clear();
            self.row_scratch.resize(self.headers.len(), None);
        }
        Ok(())
    }

    #[inline(always)]
    fn cell(&mut self, col: usize, bytes: &[u8], quoted: bool) -> Result<(), ()> {
        if self.need_header {
            self.headers.push(bytes.to_vec());
            return Ok(());
        }
        if self.projection.is_some() {
            self.row_scratch[col] = Some((bytes.to_vec(), quoted));
            return Ok(());
        }
        if !self.has_header && col >= self.cols.len() {
            while self.cols.len() <= col {
                let mut storage = ColStorage::new_empty();
                if self.row_count > 0 {
                    storage = ColStorage::AllNone(self.row_count);
                }
                self.cols.push(storage);
            }
        }
        if col < self.cols.len() {
            if self.cast_auto {
                self.cols[col].push_auto(bytes, quoted);
            } else {
                self.cols[col].push_raw_str(bytes);
            }
        }
        Ok(())
    }

    #[inline(always)]
    fn end_row(&mut self, cols_seen: usize) -> Result<Control, ()> {
        if self.need_header {
            let hdrs = std::mem::take(&mut self.headers);
            self.init_headers(hdrs);
            return Ok(Control::Continue);
        }

        if let Some(ref proj) = self.projection {
            for (out_c, src_opt) in proj.source_indices.iter().enumerate() {
                match *src_opt {
                    Some(src_c) if src_c < cols_seen => {
                        if let Some((ref bytes, quoted)) = self.row_scratch[src_c] {
                            if self.cast_auto {
                                self.cols[out_c].push_auto(bytes, quoted);
                            } else {
                                self.cols[out_c].push_raw_str(bytes);
                            }
                        } else {
                            self.cols[out_c].push_none();
                        }
                    }
                    _ => self.cols[out_c].push_none(),
                }
            }
        } else if cols_seen < self.cols.len() {
            for col in cols_seen..self.cols.len() {
                self.cols[col].push_none();
            }
        }

        self.row_count += 1;
        if let Some(lim) = self.limit
            && self.row_count >= lim
        {
            return Ok(Control::Stop);
        }
        Ok(Control::Continue)
    }
}

// ---------------------------------------------------------------------------
// Public PyO3 parsing functions
// ---------------------------------------------------------------------------

fn empty_result(
    py: Python<'_>,
    header_mode: &HeaderMode,
    layout_columns: bool,
    requested_columns: Option<&[Vec<u8>]>,
) -> PyResult<Py<PyAny>> {
    if layout_columns && header_mode.has_header() {
        if let HeaderMode::Explicit(hdrs) = header_mode {
            let names: Vec<Vec<u8>> = if let Some(req) = requested_columns {
                req.to_vec()
            } else {
                hdrs.clone()
            };
            let dict = unsafe { ffi::PyDict_New() };
            if dict.is_null() {
                return Err(PyErr::fetch(py));
            }
            for name in names {
                let k = unsafe { new_py_str(py, &name)? };
                let v = unsafe { ffi::PyList_New(0) };
                if v.is_null() {
                    unsafe {
                        ffi::Py_DECREF(k);
                        ffi::Py_DECREF(dict);
                    }
                    return Err(PyErr::fetch(py));
                }
                let rc = unsafe { ffi::PyDict_SetItem(dict, k, v) };
                unsafe {
                    ffi::Py_DECREF(k);
                    ffi::Py_DECREF(v);
                }
                if rc != 0 {
                    unsafe { ffi::Py_DECREF(dict) };
                    return Err(PyErr::fetch(py));
                }
            }
            return Ok(unsafe { py_from_owned_ptr(py, dict) });
        }
        return Ok(pyo3::types::PyDict::new(py).into_any().unbind());
    }
    Ok(pyo3::types::PyList::empty(py).into_any().unbind())
}

#[allow(clippy::too_many_arguments)]
pub fn parse_raw_slice(
    py: Python<'_>,
    raw: &[u8],
    immutable_for_detach: bool,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header_mode: HeaderMode,
    cast_auto: bool,
    compiled_casts: Option<Vec<CompiledCast>>,
    requested_columns: Option<Vec<Vec<u8>>>,
    layout_columns: bool,
    skip: usize,
    limit: Option<usize>,
) -> PyResult<Py<PyAny>> {
    if let Some(0) = limit {
        return empty_result(
            py,
            &header_mode,
            layout_columns,
            requested_columns.as_deref(),
        );
    }

    let delim_bytes = delimiter.filter(|s| !s.is_empty()).map(|s| s.as_bytes());
    let nl_bytes = newline.filter(|s| !s.is_empty()).map(|s| s.as_bytes());

    let mut data = strip_bom(raw);
    if skip > 0 {
        let res = skip_rows(data, skip, false, false, nl_bytes);
        data = &data[res.offset..];
    }
    if is_blank_ws(data) {
        return empty_result(
            py,
            &header_mode,
            layout_columns,
            requested_columns.as_deref(),
        );
    }

    if layout_columns && compiled_casts.is_none() {
        let mut col_sink = ColumnarSink::new(header_mode, cast_auto, requested_columns, limit);
        if immutable_for_detach {
            let nl = match nl_bytes {
                Some(n) => n,
                None => detect_newline(data).as_bytes(),
            };
            let delim = match delim_bytes {
                Some(d) => d,
                None => detect_delimiter(data).as_bytes(),
            };
            let cfg = crate::core::scanner::ScanConfig::new(delim, nl);
            py.detach(|| col_sink.scan_immutable(data, cfg));
            return col_sink.finish(py, data);
        }
        let _ = parse_whole_bytes(data, 0, delim_bytes, nl_bytes, &mut col_sink);
        return col_sink.finish(py, &[]);
    }

    if layout_columns {
        let has_hdr = header_mode.has_header();
        let req_cols_clone = requested_columns.clone();
        let mut row_sink = PyRowSink::<false>::new(
            py,
            header_mode,
            cast_auto,
            compiled_casts,
            requested_columns,
            limit,
            (data.len() / 64).clamp(16, 262_144),
        )?;
        let nl = match nl_bytes {
            Some(n) => n,
            None => detect_newline(data).as_bytes(),
        };
        let delim = match delim_bytes {
            Some(d) => d,
            None => detect_delimiter(data).as_bytes(),
        };
        crate::core::scanner::scan_csv(
            data,
            crate::core::scanner::ScanConfig::new(delim, nl),
            &mut row_sink,
        )?;
        let hdrs: Vec<Vec<u8>> = if let Some(req) = req_cols_clone {
            req
        } else {
            row_sink.headers_snapshot()
        };
        let rows_obj = row_sink.take_all()?;
        let rows_list = rows_obj.bind(py).cast::<pyo3::types::PyList>()?;
        if !has_hdr {
            let max_cols = rows_list
                .iter()
                .map(|r| r.len().unwrap_or(0))
                .max()
                .unwrap_or(0);
            let out = pyo3::types::PyList::empty(py);
            for c in 0..max_cols {
                let col_list = pyo3::types::PyList::empty(py);
                for r in rows_list.iter() {
                    let row_seq = r.cast::<pyo3::types::PyList>()?;
                    if c < row_seq.len() {
                        col_list.append(row_seq.get_item(c)?)?;
                    } else {
                        col_list.append(py.None())?;
                    }
                }
                out.append(col_list)?;
            }
            return Ok(out.into_any().unbind());
        }
        let dict = pyo3::types::PyDict::new(py);
        for name_bytes in hdrs {
            let k = unsafe { py_from_owned_ptr(py, new_py_str(py, &name_bytes)?) };
            let col_list = pyo3::types::PyList::empty(py);
            for r in rows_list.iter() {
                let d = r.cast::<pyo3::types::PyDict>()?;
                match d.get_item(k.bind(py))? {
                    Some(v) => col_list.append(v)?,
                    None => col_list.append(py.None())?,
                }
            }
            dict.set_item(k.bind(py), col_list)?;
        }
        return Ok(dict.into_any().unbind());
    }

    let nl = nl_bytes.unwrap_or_else(|| detect_newline(data).as_bytes());
    let delim = delim_bytes.unwrap_or_else(|| detect_delimiter(data).as_bytes());
    let cfg = crate::core::scanner::ScanConfig::new(delim, nl);
    let cached = data.len() >= 65_536
        && limit.is_none_or(|n| n >= 128)
        && compiled_casts.is_none()
        && requested_columns.is_none()
        && delim.len() == 1
        && cfg.standard_newline
        && sample_has_repeated_fields(data, delim[0]);
    let source_is_ascii = immutable_for_detach
        && limit.is_none()
        && compiled_casts.is_none()
        && data.len() >= 4096
        && data.is_ascii();
    if immutable_for_detach
        && data.len() >= 2 * 1024 * 1024
        && compiled_casts.is_none()
        && requested_columns.is_none()
        && limit.is_none()
        && cfg.standard_newline
        && delim.len() == 1
        && !matches!(delim[0], b'"' | b'\n' | b'\r')
        && std::thread::available_parallelism().is_ok_and(|n| n.get() > 1)
    {
        let parse = if cached {
            row_blocks::parse::<true>
        } else {
            row_blocks::parse::<false>
        };
        return parse(py, data, cfg, header_mode, cast_auto, source_is_ascii);
    }
    if !cached && matches!(header_mode, HeaderMode::None) && !cast_auto && compiled_casts.is_none()
    {
        let mut sink = RawRows {
            py,
            source_is_ascii,
            row: OwnedPyVec::with_capacity(16),
            rows: OwnedPyVec::with_capacity((data.len() / 64).clamp(16, 262_144)),
            limit,
        };
        crate::core::scanner::scan_csv(data, cfg, &mut sink)?;
        return unsafe { sink.rows.drain_to_py_list(py) };
    }
    let parse_rows = if cached {
        parse_rows::<true>
    } else {
        parse_rows::<false>
    };
    parse_rows(
        py,
        data,
        source_is_ascii,
        cfg,
        header_mode,
        cast_auto,
        compiled_casts,
        requested_columns,
        limit,
    )
}

#[allow(clippy::too_many_arguments)]
fn parse_rows<const CACHE: bool>(
    py: Python<'_>,
    data: &[u8],
    source_is_ascii: bool,
    cfg: crate::core::scanner::ScanConfig<'_>,
    header_mode: HeaderMode,
    cast_auto: bool,
    compiled_casts: Option<Vec<CompiledCast>>,
    requested_columns: Option<Vec<Vec<u8>>>,
    limit: Option<usize>,
) -> PyResult<Py<PyAny>> {
    let mut row_sink = PyRowSink::<CACHE>::new(
        py,
        header_mode,
        cast_auto,
        compiled_casts,
        requested_columns,
        limit,
        (data.len() / 64).clamp(16, 262_144),
    )?;
    row_sink.source_is_ascii = source_is_ascii;
    crate::core::scanner::scan_csv(data, cfg, &mut row_sink)?;
    row_sink.take_all()
}

#[pyfunction]
#[pyo3(signature = (source, delimiter=None, newline=None, header=None, cast=None, columns=None, layout="rows", skip=0, limit=None))]
#[allow(clippy::too_many_arguments)]
pub fn parse_bytes(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    layout: &str,
    skip: isize,
    limit: Option<isize>,
) -> PyResult<Py<PyAny>> {
    let layout_columns = match layout {
        "rows" => false,
        "columns" => true,
        _ => {
            return Err(pyo3::exceptions::PyValueError::new_err(format!(
                "Invalid layout: {layout:?}. Expected 'rows' or 'columns'."
            )));
        }
    };
    let header_mode = parse_header_mode(header)?;
    let (cast_auto, compiled_casts) = match cast {
        None => (true, None),
        Some(c) => compile_parse_casts(py, c)?,
    };
    let req_cols = parse_columns_opt(columns)?;
    let skip_n = usize::try_from(skip.max(0)).unwrap_or(0);
    let limit_n = limit.map(|l| usize::try_from(l.max(0)).unwrap_or(0));

    let mut buf = extract_buffer_bytes(source)?;
    if let Some(casts) = &compiled_casts
        && !buf.is_immutable()
        && limit_n != Some(0)
        && casts
            .iter()
            .any(|c| !matches!(c, CompiledCast::Str | CompiledCast::Bool))
    {
        // Numeric cast names can call a Python builtin, and custom casts call user code.
        // Even a read-only view may expose storage writable through its exporter.
        buf = crate::py_util::VecOrBorrowed::Owned(buf.as_slice().to_vec());
    }
    let immutable = buf.is_immutable();
    parse_raw_slice(
        py,
        buf.as_slice(),
        immutable,
        delimiter,
        newline,
        header_mode,
        cast_auto,
        compiled_casts,
        req_cols,
        layout_columns,
        skip_n,
        limit_n,
    )
}

#[pyfunction]
#[pyo3(signature = (source, delimiter=None, newline=None, header=None, cast=None, columns=None, layout="rows", skip=0, limit=None))]
#[allow(clippy::too_many_arguments)]
pub fn parse_str(
    py: Python<'_>,
    source: &Bound<'_, pyo3::types::PyString>,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    layout: &str,
    skip: isize,
    limit: Option<isize>,
) -> PyResult<Py<PyAny>> {
    let layout_columns = match layout {
        "rows" => false,
        "columns" => true,
        _ => {
            return Err(pyo3::exceptions::PyValueError::new_err(format!(
                "Invalid layout: {layout:?}. Expected 'rows' or 'columns'."
            )));
        }
    };
    let header_mode = parse_header_mode(header)?;
    let (cast_auto, compiled_casts) = match cast {
        None => (true, None),
        Some(c) => compile_parse_casts(py, c)?,
    };
    let req_cols = parse_columns_opt(columns)?;
    let skip_n = usize::try_from(skip.max(0)).unwrap_or(0);
    let limit_n = limit.map(|l| usize::try_from(l.max(0)).unwrap_or(0));

    let raw_cow = py_str_as_bytes(source)?;
    // `str` in Python is immutable; its cached UTF-8 pointer stays valid for the whole call.
    parse_raw_slice(
        py,
        raw_cow.as_ref(),
        true,
        delimiter,
        newline,
        header_mode,
        cast_auto,
        compiled_casts,
        req_cols,
        layout_columns,
        skip_n,
        limit_n,
    )
}

#[pyfunction]
#[pyo3(signature = (path, delimiter=None, newline=None, header=None, cast=None, columns=None, layout="rows", skip=0, limit=None))]
#[allow(clippy::too_many_arguments)]
pub fn parse_path(
    py: Python<'_>,
    path: String,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    layout: &str,
    skip: isize,
    limit: Option<isize>,
) -> PyResult<Py<PyAny>> {
    let layout_columns = match layout {
        "rows" => false,
        "columns" => true,
        _ => {
            return Err(pyo3::exceptions::PyValueError::new_err(format!(
                "Invalid layout: {layout:?}. Expected 'rows' or 'columns'."
            )));
        }
    };
    let header_mode = parse_header_mode(header)?;
    let (cast_auto, compiled_casts) = match cast {
        None => (true, None),
        Some(c) => compile_parse_casts(py, c)?,
    };
    let req_cols = parse_columns_opt(columns)?;
    let skip_n = usize::try_from(skip.max(0)).unwrap_or(0);
    let limit_n = limit.map(|l| usize::try_from(l.max(0)).unwrap_or(0));

    let bytes = py.detach(|| std::fs::read(&path)).map_err(PyErr::from)?;

    parse_raw_slice(
        py,
        &bytes,
        true,
        delimiter,
        newline,
        header_mode,
        cast_auto,
        compiled_casts,
        req_cols,
        layout_columns,
        skip_n,
        limit_n,
    )
}

#[pyfunction]
pub fn detect_delimiter_py(source: &Bound<'_, PyAny>) -> PyResult<&'static str> {
    if let Ok(s) = source.cast::<pyo3::types::PyString>() {
        let cow = py_str_as_bytes(s)?;
        return Ok(detect_delimiter(cow.as_ref()));
    }
    let buf = extract_buffer_bytes(source)?;
    Ok(detect_delimiter(buf.as_slice()))
}

#[pyfunction]
pub fn detect_newline_py(source: &Bound<'_, PyAny>) -> PyResult<&'static str> {
    if let Ok(s) = source.cast::<pyo3::types::PyString>() {
        let cow = py_str_as_bytes(s)?;
        return Ok(detect_newline(cow.as_ref()));
    }
    let buf = extract_buffer_bytes(source)?;
    Ok(detect_newline(buf.as_slice()))
}

// Keep `c_char` import clean when `Py_LIMITED_API` isn't enabled.
#[allow(dead_code)]
const _C_CHAR_SIZE: usize = std::mem::size_of::<c_char>();
