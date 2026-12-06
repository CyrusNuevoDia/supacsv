use std::fs::File;
use std::io::{BufReader, Read};

use pyo3::ffi;
use pyo3::prelude::*;

use crate::core::scanner::{Control, RowSink, StreamSplitter};
use crate::py_parse::{ColumnProjection, HeaderMode, parse_columns_opt, parse_header_mode};
use crate::py_util::{
    CompiledCast, OwnedPyVec, apply_compiled_cast, cast_cell_to_py, compile_parse_casts,
    extract_buffer_bytes, new_dict_presized, new_py_str, new_py_str_hashed, py_from_borrowed_ptr,
    py_from_owned_ptr, py_str_as_bytes, set_list_item_unchecked,
};

const STREAM_CHUNK_SIZE: usize = 262_144;

struct StreamParseState {
    has_header: bool,
    need_header: bool,
    cast_auto: bool,
    compiled_casts: Option<Vec<CompiledCast>>,
    requested_columns: Option<Vec<Vec<u8>>>,
    limit: Option<usize>,
    emitted: usize,
    headers: Vec<Vec<u8>>,
    header_keys: Vec<Py<PyAny>>,
    projection: Option<ColumnProjection>,
    proj_keys: Vec<Py<PyAny>>,
}

impl StreamParseState {
    fn new(
        py: Python<'_>,
        header_mode: HeaderMode,
        cast_auto: bool,
        compiled_casts: Option<Vec<CompiledCast>>,
        requested_columns: Option<Vec<Vec<u8>>>,
        limit: Option<usize>,
    ) -> PyResult<Self> {
        let has_header = header_mode.has_header();
        let req_cols = if has_header { requested_columns } else { None };
        let mut st = Self {
            has_header,
            need_header: matches!(header_mode, HeaderMode::Auto),
            cast_auto,
            compiled_casts,
            requested_columns: req_cols,
            limit,
            emitted: 0,
            headers: Vec::new(),
            header_keys: Vec::new(),
            projection: None,
            proj_keys: Vec::new(),
        };
        if let HeaderMode::Explicit(hdrs) = header_mode {
            st.init_headers(py, hdrs)?;
        }
        Ok(st)
    }

    fn init_headers(&mut self, py: Python<'_>, hdrs: Vec<Vec<u8>>) -> PyResult<()> {
        self.headers = hdrs;
        if let Some(ref req) = self.requested_columns {
            let proj = ColumnProjection::from_headers(&self.headers, req);
            let mut pkeys = Vec::with_capacity(proj.names.len());
            for name in &proj.names {
                let ptr = unsafe { new_py_str_hashed(py, name)? };
                pkeys.push(unsafe { py_from_owned_ptr(py, ptr) });
            }
            self.proj_keys = pkeys;
            self.projection = Some(proj);
        } else {
            let mut hkeys = Vec::with_capacity(self.headers.len());
            for name in &self.headers {
                let ptr = unsafe { new_py_str_hashed(py, name)? };
                hkeys.push(unsafe { py_from_owned_ptr(py, ptr) });
            }
            self.header_keys = hkeys;
        }
        self.need_header = false;
        Ok(())
    }

    #[inline]
    fn limit_reached(&self) -> bool {
        matches!(self.limit, Some(lim) if self.emitted >= lim)
    }
}

struct StreamBatchSink<'a, 'py> {
    py: Python<'py>,
    state: &'a mut StreamParseState,
    header_buf: Vec<Vec<u8>>,
    cur_cells: OwnedPyVec,
    cur_dict: *mut ffi::PyObject,
    rows: OwnedPyVec,
}

impl<'a, 'py> StreamBatchSink<'a, 'py> {
    fn new(py: Python<'py>, state: &'a mut StreamParseState) -> Self {
        Self {
            py,
            state,
            header_buf: Vec::new(),
            cur_cells: OwnedPyVec::with_capacity(16),
            cur_dict: std::ptr::null_mut(),
            rows: OwnedPyVec::with_capacity(2048),
        }
    }

    #[inline]
    fn cast_cell(&self, col: usize, bytes: &[u8], quoted: bool) -> PyResult<*mut ffi::PyObject> {
        if let Some(ref casts) = self.state.compiled_casts {
            if let Some(c) = casts.get(col) {
                return unsafe { apply_compiled_cast(self.py, c, bytes) };
            }
            return unsafe { new_py_str(self.py, bytes) };
        }
        unsafe { cast_cell_to_py(self.py, bytes, quoted, self.state.cast_auto) }
    }

    fn take_rows(&mut self) -> PyResult<Py<PyAny>> {
        unsafe { self.rows.drain_to_py_list(self.py) }
    }
}

impl Drop for StreamBatchSink<'_, '_> {
    fn drop(&mut self) {
        if !self.cur_dict.is_null() {
            unsafe { ffi::Py_DECREF(self.cur_dict) };
            self.cur_dict = std::ptr::null_mut();
        }
    }
}

impl RowSink for StreamBatchSink<'_, '_> {
    type Error = PyErr;

    #[inline(always)]
    fn need_header(&self) -> bool {
        self.state.need_header
    }

    #[inline(always)]
    fn keep_col(&self, col: usize) -> bool {
        if self.state.need_header {
            return true;
        }
        if let Some(ref proj) = self.state.projection {
            return *proj.keep_mask.get(col).unwrap_or(&false);
        }
        if self.state.has_header {
            return col < self.state.header_keys.len();
        }
        true
    }

    #[inline(always)]
    fn max_keep_col(&self) -> Option<usize> {
        if self.state.need_header {
            return None;
        }
        if let Some(ref proj) = self.state.projection {
            return proj.max_source_index;
        }
        if self.state.has_header {
            return if self.state.header_keys.is_empty() {
                None
            } else {
                Some(self.state.header_keys.len() - 1)
            };
        }
        None
    }

    #[inline(always)]
    fn begin_row(&mut self) -> PyResult<()> {
        if self.state.need_header {
            self.header_buf.clear();
            return Ok(());
        }
        if self.state.has_header && self.state.projection.is_none() {
            let d = unsafe { new_dict_presized(self.state.header_keys.len()) };
            if d.is_null() {
                return Err(PyErr::fetch(self.py));
            }
            self.cur_dict = d;
        } else if self.state.projection.is_some() {
            self.cur_cells.items.clear();
            self.cur_cells
                .items
                .resize(self.state.headers.len(), std::ptr::null_mut());
        } else {
            self.cur_cells.items.clear();
        }
        Ok(())
    }

    #[inline(always)]
    fn cell(&mut self, col: usize, bytes: &[u8], quoted: bool) -> PyResult<()> {
        if self.state.need_header {
            self.header_buf.push(bytes.to_vec());
            return Ok(());
        }
        let val = self.cast_cell(col, bytes, quoted)?;
        if self.state.has_header && self.state.projection.is_none() {
            let key = self.state.header_keys[col].as_ptr();
            let rc = unsafe { ffi::PyDict_SetItem(self.cur_dict, key, val) };
            unsafe { ffi::Py_DECREF(val) };
            if rc != 0 {
                return Err(PyErr::fetch(self.py));
            }
        } else if self.state.projection.is_some() {
            self.cur_cells.items[col] = val;
        } else {
            self.cur_cells.push(val);
        }
        Ok(())
    }

    #[inline(always)]
    fn end_row(&mut self, cols_seen: usize) -> PyResult<Control> {
        if self.state.need_header {
            let hdrs = std::mem::take(&mut self.header_buf);
            self.state.init_headers(self.py, hdrs)?;
            return Ok(Control::Continue);
        }

        if let Some(ref proj) = self.state.projection {
            let d = unsafe { new_dict_presized(proj.names.len()) };
            if d.is_null() {
                return Err(PyErr::fetch(self.py));
            }
            let none = self.py.None();
            let none_ptr = none.as_ptr();
            for (out_idx, src_opt) in proj.source_indices.iter().enumerate() {
                let key = self.state.proj_keys[out_idx].as_ptr();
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
            for ptr in &mut self.cur_cells.items {
                if !ptr.is_null() {
                    unsafe { ffi::Py_DECREF(*ptr) };
                    *ptr = std::ptr::null_mut();
                }
            }
            self.rows.push(d);
        } else if self.state.has_header {
            let ncols = self.state.header_keys.len();
            if cols_seen < ncols {
                let none = self.py.None();
                let none_ptr = none.as_ptr();
                for col in cols_seen..ncols {
                    let key = self.state.header_keys[col].as_ptr();
                    let rc = unsafe { ffi::PyDict_SetItem(self.cur_dict, key, none_ptr) };
                    if rc != 0 {
                        return Err(PyErr::fetch(self.py));
                    }
                }
            }
            let d = self.cur_dict;
            self.cur_dict = std::ptr::null_mut();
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

        self.state.emitted += 1;
        if let Some(lim) = self.state.limit
            && self.state.emitted >= lim
        {
            return Ok(Control::Stop);
        }
        Ok(Control::Continue)
    }
}

enum SyncSource {
    InMemory {
        _owner: Py<PyAny>,
        ptr: *const u8,
        len: usize,
        offset: usize,
    },
    OwnedBytes {
        data: Vec<u8>,
        offset: usize,
    },
    File(BufReader<File>),
    PyRead {
        reader: Py<PyAny>,
        accepts_size: bool,
    },
    PyIter(Py<PyAny>),
    Done,
}

// Safety: `SyncSource` holds `Py<PyAny>` and raw pointers only into pinned Python `PyBytes`/`PyString`
// owners kept alive inside `owner`; accessed strictly under GIL via PyO3 `&mut self`.
unsafe impl Send for SyncSource {}
unsafe impl Sync for SyncSource {}

#[pyclass]
pub struct StreamReader {
    source: SyncSource,
    splitter: StreamSplitter,
    state: StreamParseState,
    batch: Py<PyAny>,
    batch_len: usize,
    cursor: usize,
    finished: bool,
}

impl StreamReader {
    fn pull_next_batch(&mut self, py: Python<'_>) -> PyResult<bool> {
        while !self.finished && !self.state.limit_reached() {
            let mut sink = StreamBatchSink::new(py, &mut self.state);
            let eof = match &mut self.source {
                SyncSource::Done => true,
                SyncSource::InMemory {
                    ptr, len, offset, ..
                } => {
                    if *offset >= *len {
                        true
                    } else {
                        let end = (*offset + STREAM_CHUNK_SIZE).min(*len);
                        let slice = unsafe {
                            std::slice::from_raw_parts((*ptr).add(*offset), end - *offset)
                        };
                        *offset = end;
                        self.splitter.push_chunk(slice, &mut sink)?;
                        false
                    }
                }
                SyncSource::OwnedBytes { data, offset } => {
                    if *offset >= data.len() {
                        true
                    } else {
                        let end = (*offset + STREAM_CHUNK_SIZE).min(data.len());
                        let slice = &data[*offset..end];
                        *offset = end;
                        self.splitter.push_chunk(slice, &mut sink)?;
                        false
                    }
                }
                SyncSource::File(reader) => {
                    let mut buf = vec![0u8; STREAM_CHUNK_SIZE];
                    let n = py.detach(|| reader.read(&mut buf)).map_err(PyErr::from)?;
                    if n == 0 {
                        true
                    } else {
                        self.splitter.push_chunk(&buf[..n], &mut sink)?;
                        false
                    }
                }
                SyncSource::PyRead {
                    reader,
                    accepts_size,
                } => {
                    let bound_reader = reader.bind(py);
                    let chunk_obj = if *accepts_size {
                        match bound_reader.call_method1("read", (STREAM_CHUNK_SIZE,)) {
                            Ok(obj) => obj,
                            Err(err) if err.is_instance_of::<pyo3::exceptions::PyTypeError>(py) => {
                                *accepts_size = false;
                                bound_reader.call_method0("read")?
                            }
                            Err(err) => return Err(err),
                        }
                    } else {
                        bound_reader.call_method0("read")?
                    };
                    if chunk_obj.is_none() {
                        true
                    } else if let Ok(s) = chunk_obj.cast::<pyo3::types::PyString>() {
                        let cow = py_str_as_bytes(s)?;
                        if cow.is_empty() {
                            true
                        } else {
                            self.splitter.push_chunk(cow.as_ref(), &mut sink)?;
                            false
                        }
                    } else {
                        let buf = extract_buffer_bytes(&chunk_obj)?;
                        if buf.as_slice().is_empty() {
                            true
                        } else {
                            self.splitter.push_chunk(buf.as_slice(), &mut sink)?;
                            false
                        }
                    }
                }
                SyncSource::PyIter(iter) => {
                    let next_ptr = unsafe { ffi::PyIter_Next(iter.as_ptr()) };
                    if next_ptr.is_null() {
                        if let Some(err) = PyErr::take(py) {
                            return Err(err);
                        }
                        true
                    } else {
                        let chunk_obj = unsafe { Bound::from_owned_ptr(py, next_ptr) };
                        if let Ok(s) = chunk_obj.cast::<pyo3::types::PyString>() {
                            let cow = py_str_as_bytes(s)?;
                            self.splitter.push_chunk(cow.as_ref(), &mut sink)?;
                        } else {
                            let buf = extract_buffer_bytes(&chunk_obj)?;
                            self.splitter.push_chunk(buf.as_slice(), &mut sink)?;
                        }
                        false
                    }
                }
            };

            if eof {
                self.finished = true;
                self.source = SyncSource::Done;
                if !sink.state.limit_reached() {
                    self.splitter.finish(&mut sink)?;
                }
            }

            let list = sink.take_rows()?;
            let n = list.bind(py).len()?;
            if n > 0 {
                self.batch = list;
                self.batch_len = n;
                self.cursor = 0;
                return Ok(true);
            }
        }
        self.finished = true;
        self.source = SyncSource::Done;
        Ok(false)
    }
}

#[pymethods]
impl StreamReader {
    fn __iter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    fn __next__(&mut self, py: Python<'_>) -> PyResult<Option<Py<PyAny>>> {
        if self.cursor < self.batch_len {
            let list = self.batch.bind(py);
            let ptr = unsafe { ffi::PyList_GetItem(list.as_ptr(), self.cursor as ffi::Py_ssize_t) };
            self.cursor += 1;
            if ptr.is_null() {
                return Err(PyErr::fetch(py));
            }
            let obj = unsafe { py_from_borrowed_ptr(py, ptr) };
            return Ok(Some(obj));
        }

        if self.pull_next_batch(py)? {
            let list = self.batch.bind(py);
            let ptr = unsafe { ffi::PyList_GetItem(list.as_ptr(), 0) };
            self.cursor = 1;
            if ptr.is_null() {
                return Err(PyErr::fetch(py));
            }
            return Ok(Some(unsafe { py_from_borrowed_ptr(py, ptr) }));
        }
        Ok(None)
    }

    fn close(&mut self) {
        self.finished = true;
        self.source = SyncSource::Done;
        self.batch_len = 0;
        self.cursor = 0;
    }

    fn __enter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    #[pyo3(signature = (_exc_type=None, _exc_val=None, _exc_tb=None))]
    fn __exit__(
        &mut self,
        _exc_type: Option<&Bound<'_, PyAny>>,
        _exc_val: Option<&Bound<'_, PyAny>>,
        _exc_tb: Option<&Bound<'_, PyAny>>,
    ) {
        self.close();
    }
}

#[pyclass]
pub struct AsyncStreamFeed {
    splitter: StreamSplitter,
    state: StreamParseState,
    finished: bool,
}

#[pymethods]
impl AsyncStreamFeed {
    fn feed(&mut self, py: Python<'_>, chunk: &Bound<'_, PyAny>) -> PyResult<Py<PyAny>> {
        if self.finished || self.state.limit_reached() {
            return Ok(pyo3::types::PyList::empty(py).into_any().unbind());
        }
        let mut sink = StreamBatchSink::new(py, &mut self.state);
        if let Ok(s) = chunk.cast::<pyo3::types::PyString>() {
            let cow = py_str_as_bytes(s)?;
            self.splitter.push_chunk(cow.as_ref(), &mut sink)?;
        } else {
            let buf = extract_buffer_bytes(chunk)?;
            self.splitter.push_chunk(buf.as_slice(), &mut sink)?;
        }
        sink.take_rows()
    }

    fn finish(&mut self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        if self.finished || self.state.limit_reached() {
            self.finished = true;
            return Ok(pyo3::types::PyList::empty(py).into_any().unbind());
        }
        self.finished = true;
        let mut sink = StreamBatchSink::new(py, &mut self.state);
        self.splitter.finish(&mut sink)?;
        sink.take_rows()
    }

    #[getter]
    fn limit_reached(&self) -> bool {
        self.state.limit_reached()
    }
}

#[allow(clippy::too_many_arguments)]
fn build_stream_components(
    py: Python<'_>,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    skip: isize,
    limit: Option<isize>,
) -> PyResult<(StreamSplitter, StreamParseState)> {
    let header_mode = parse_header_mode(header)?;
    let (cast_auto, compiled_casts) = match cast {
        None => (true, None),
        Some(c) => compile_parse_casts(py, c)?,
    };
    let req_cols = parse_columns_opt(columns)?;
    let skip_n = usize::try_from(skip.max(0)).unwrap_or(0);
    let limit_n = limit.map(|l| usize::try_from(l.max(0)).unwrap_or(0));

    let splitter = StreamSplitter::new(
        skip_n,
        delimiter.filter(|s| !s.is_empty()).map(|s| s.as_bytes()),
        newline.filter(|s| !s.is_empty()).map(|s| s.as_bytes()),
    );
    let state = StreamParseState::new(
        py,
        header_mode,
        cast_auto,
        compiled_casts,
        req_cols,
        limit_n,
    )?;
    Ok((splitter, state))
}

#[pyfunction]
#[pyo3(signature = (source, *, mode="auto", delimiter=None, newline=None, header=None, cast=None, columns=None, skip=0, limit=None, preserve_empty=false, strip_bom=true))]
#[allow(clippy::too_many_arguments)]
pub fn create_stream_reader(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    mode: &str,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    skip: isize,
    limit: Option<isize>,
    preserve_empty: bool,
    strip_bom: bool,
) -> PyResult<StreamReader> {
    let (splitter, state) =
        build_stream_components(py, delimiter, newline, header, cast, columns, skip, limit)?;
    let splitter = splitter.with_stdlib_compat(preserve_empty, strip_bom);

    let sync_source = match mode {
        "str" => {
            let s = source.cast::<pyo3::types::PyString>()?;
            let cow = py_str_as_bytes(s)?;
            match cow {
                std::borrow::Cow::Borrowed(slice) => SyncSource::InMemory {
                    _owner: source.clone().unbind(),
                    ptr: slice.as_ptr(),
                    len: slice.len(),
                    offset: 0,
                },
                std::borrow::Cow::Owned(vec) => SyncSource::OwnedBytes {
                    data: vec,
                    offset: 0,
                },
            }
        }
        "bytes" => {
            if let Ok(b) = source.cast::<pyo3::types::PyBytes>() {
                let slice = b.as_bytes();
                SyncSource::InMemory {
                    _owner: source.clone().unbind(),
                    ptr: slice.as_ptr(),
                    len: slice.len(),
                    offset: 0,
                }
            } else {
                let buf = extract_buffer_bytes(source)?;
                SyncSource::OwnedBytes {
                    data: buf.as_slice().to_vec(),
                    offset: 0,
                }
            }
        }
        "path" => {
            let path: String = source.extract()?;
            let file = File::open(&path).map_err(PyErr::from)?;
            SyncSource::File(BufReader::with_capacity(STREAM_CHUNK_SIZE, file))
        }
        "read" => SyncSource::PyRead {
            reader: source.clone().unbind(),
            accepts_size: true,
        },
        "iter" => {
            let iter_ptr = unsafe { ffi::PyObject_GetIter(source.as_ptr()) };
            if iter_ptr.is_null() {
                return Err(PyErr::fetch(py));
            }
            let iter_obj = unsafe { py_from_owned_ptr(py, iter_ptr) };
            SyncSource::PyIter(iter_obj)
        }
        _ => {
            return Err(pyo3::exceptions::PyValueError::new_err(format!(
                "Invalid stream mode: {mode}"
            )));
        }
    };

    let finished = state.limit_reached();
    Ok(StreamReader {
        source: sync_source,
        splitter,
        state,
        batch: pyo3::types::PyList::empty(py).into_any().unbind(),
        batch_len: 0,
        cursor: 0,
        finished,
    })
}

#[pyfunction]
#[pyo3(signature = (*, delimiter=None, newline=None, header=None, cast=None, columns=None, skip=0, limit=None))]
#[allow(clippy::too_many_arguments)]
pub fn create_async_stream_feed(
    py: Python<'_>,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header: Option<&Bound<'_, PyAny>>,
    cast: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    skip: isize,
    limit: Option<isize>,
) -> PyResult<AsyncStreamFeed> {
    let (splitter, state) =
        build_stream_components(py, delimiter, newline, header, cast, columns, skip, limit)?;
    let finished = state.limit_reached();
    Ok(AsyncStreamFeed {
        splitter,
        state,
        finished,
    })
}
