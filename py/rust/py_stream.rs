use std::cell::UnsafeCell;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex};

use pyo3::exceptions::{PyRuntimeError, PyTypeError, PyValueError};
use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::types::{PyByteArray, PyBytes, PyDict, PyList, PyMapping, PyMemoryView, PyString};

use crate::core::scanner::{Control, RowSink, StreamSplitter};
use crate::py_parse::stream_blocks::{
    BlockStreamConsumer, BlockStreamSource, FastRowStep, ProducerConfig,
};
use crate::py_parse::{
    ColumnProjection, CompiledCast, FrozenDictFactory, HeaderMode, VecOrBorrowed,
    apply_compiled_cast, cast_cell_with, compile_parse_casts, drain_to_py_tuple_ptr,
    extract_buffer_bytes, new_py_str_hashed, new_row_template, parse_columns_opt,
    parse_header_mode, py_from_borrowed_ptr, py_str_as_bytes, set_list_item_unchecked,
};
use crate::py_util::{OwnedPyVec, new_field_str, new_py_str, py_from_owned_ptr};

const STREAM_CHUNK_SIZE: usize = 262_144;

#[inline]
const fn is_free_threaded() -> bool {
    std::mem::size_of::<ffi::PyObject>() != 2 * std::mem::size_of::<usize>()
}

thread_local! {
    static THREAD_TAG: u8 = const { 0 };
}

const CONTENDED_BIT: usize = 1;
const ANON_OWNER: usize = 2; // Fallback non-zero tag (shifted) when TLS is unavailable

#[inline]
fn current_thread_word() -> usize {
    let tag = THREAD_TAG
        .try_with(|t| std::ptr::from_ref(t) as usize)
        .unwrap_or(0);
    let shifted = tag << 1;
    if shifted == 0 { ANON_OWNER } else { shifted }
}

struct LockedState<T> {
    owner: AtomicUsize,
    wait_lock: Mutex<()>,
    wait_cvar: Condvar,
    value: UnsafeCell<T>,
}

unsafe impl<T: Send> Send for LockedState<T> {}
unsafe impl<T: Send> Sync for LockedState<T> {}

struct StateGuard<'a, T> {
    lock: &'a LockedState<T>,
    value: &'a mut T,
}

impl<T> std::ops::Deref for StateGuard<'_, T> {
    type Target = T;

    #[inline]
    fn deref(&self) -> &T {
        self.value
    }
}

impl<T> std::ops::DerefMut for StateGuard<'_, T> {
    #[inline]
    fn deref_mut(&mut self) -> &mut T {
        self.value
    }
}

impl<T> Drop for StateGuard<'_, T> {
    #[inline]
    fn drop(&mut self) {
        let prev = self.lock.owner.swap(0, Ordering::Release);
        if (prev & CONTENDED_BIT) != 0 {
            self.lock.wake_waiters();
        }
    }
}

impl<T> LockedState<T> {
    #[cold]
    fn wake_waiters(&self) {
        let _guard = self.wait_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.wait_cvar.notify_all();
    }
}

impl<T: Send> LockedState<T> {
    fn new(value: T) -> Self {
        Self {
            owner: AtomicUsize::new(0),
            wait_lock: Mutex::new(()),
            wait_cvar: Condvar::new(),
            value: UnsafeCell::new(value),
        }
    }

    #[inline(always)]
    fn is_busy(&self) -> bool {
        self.owner.load(Ordering::Relaxed) != 0
    }

    /// Safety: caller must hold the GIL on a non-free-threaded build, verify `!is_busy()`,
    /// and never release the GIL or invoke Python callbacks while the reference is live.
    #[inline(always)]
    #[allow(clippy::mut_from_ref)]
    unsafe fn get_mut_unchecked(&self) -> &mut T {
        unsafe { &mut *self.value.get() }
    }

    #[inline]
    fn try_lock(&self) -> Option<StateGuard<'_, T>> {
        self.owner
            .compare_exchange(0, ANON_OWNER, Ordering::Acquire, Ordering::Relaxed)
            .ok()?;
        let value = unsafe { &mut *self.value.get() };
        Some(StateGuard { lock: self, value })
    }

    #[inline]
    fn lock(&self, py: Python<'_>, label: &str) -> PyResult<StateGuard<'_, T>> {
        let me = current_thread_word();
        match self
            .owner
            .compare_exchange(0, me, Ordering::Acquire, Ordering::Relaxed)
        {
            Ok(_) => {
                let value = unsafe { &mut *self.value.get() };
                Ok(StateGuard { lock: self, value })
            }
            Err(cur) => self.lock_contended(py, label, me, cur),
        }
    }

    #[cold]
    fn lock_contended(
        &self,
        py: Python<'_>,
        label: &str,
        me: usize,
        initial: usize,
    ) -> PyResult<StateGuard<'_, T>> {
        if me != ANON_OWNER && (initial & !CONTENDED_BIT) == me {
            return Err(PyValueError::new_err(format!("{label} already executing")));
        }
        // Release the GIL while waiting so blocking File I/O in another thread cannot deadlock.
        let acquired = py.detach(|| -> Result<(), bool> {
            let mut guard = self.wait_lock.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                let cur = self.owner.load(Ordering::Acquire);
                if cur == 0 {
                    if self
                        .owner
                        .compare_exchange(0, me, Ordering::Acquire, Ordering::Relaxed)
                        .is_ok()
                    {
                        return Ok(());
                    }
                    continue;
                }
                if me != ANON_OWNER && (cur & !CONTENDED_BIT) == me {
                    return Err(true);
                }
                if (cur & CONTENDED_BIT) == 0
                    && self
                        .owner
                        .compare_exchange(
                            cur,
                            cur | CONTENDED_BIT,
                            Ordering::Relaxed,
                            Ordering::Relaxed,
                        )
                        .is_err()
                {
                    continue;
                }
                guard = self
                    .wait_cvar
                    .wait(guard)
                    .unwrap_or_else(|e| e.into_inner());
            }
        });
        if acquired.is_err() {
            return Err(PyValueError::new_err(format!("{label} already executing")));
        }
        let value = unsafe { &mut *self.value.get() };
        Ok(StateGuard { lock: self, value })
    }
}

#[derive(Default)]
struct PhysicalLines {
    total: usize,
    // The scanner reads ahead, but line_num must advance only as rows are yielded.
    batch: Vec<usize>,
}

struct StreamParseState {
    has_header: bool,
    need_header: bool,
    frozen: bool,
    frozen_dict: Option<FrozenDictFactory>,
    cast_auto: bool,
    compiled_casts: Option<Vec<CompiledCast>>,
    requested_columns: Option<Vec<Vec<u8>>>,
    limit: Option<usize>,
    emitted: usize,
    physical_lines: Option<PhysicalLines>,
    headers: Vec<Vec<u8>>,
    header_keys: Vec<Py<PyAny>>,
    header_hashes: Vec<ffi::Py_hash_t>,
    dict_template: Option<Py<PyAny>>,
    projection: Option<ColumnProjection>,
    proj_keys: Vec<Py<PyAny>>,
    proj_hashes: Vec<ffi::Py_hash_t>,
}

impl StreamParseState {
    fn new(
        py: Python<'_>,
        header_mode: HeaderMode,
        cast_auto: bool,
        compiled_casts: Option<Vec<CompiledCast>>,
        requested_columns: Option<Vec<Vec<u8>>>,
        limit: Option<usize>,
        frozen: bool,
    ) -> PyResult<Self> {
        let has_header = header_mode.has_header();
        let req_cols = if has_header { requested_columns } else { None };
        let frozen_dict = FrozenDictFactory::resolve(py, frozen && has_header)?;
        let mut st = Self {
            has_header,
            need_header: matches!(header_mode, HeaderMode::Auto),
            frozen,
            frozen_dict,
            cast_auto,
            compiled_casts,
            requested_columns: req_cols,
            limit,
            emitted: 0,
            physical_lines: None,
            headers: Vec::new(),
            header_keys: Vec::new(),
            header_hashes: Vec::new(),
            dict_template: None,
            projection: None,
            proj_keys: Vec::new(),
            proj_hashes: Vec::new(),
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
            let mut phashes = Vec::with_capacity(proj.names.len());
            for name in &proj.names {
                let ptr = unsafe { new_py_str_hashed(py, name)? };
                phashes.push(unsafe { ffi::PyObject_Hash(ptr) });
                pkeys.push(unsafe { py_from_owned_ptr(py, ptr) });
            }
            self.dict_template =
                Some(unsafe { new_row_template(py, pkeys.iter().map(Py::as_ptr))? });
            self.proj_keys = pkeys;
            self.proj_hashes = phashes;
            self.projection = Some(proj);
        } else {
            let mut hkeys = Vec::with_capacity(self.headers.len());
            let mut hhashes = Vec::with_capacity(self.headers.len());
            for name in &self.headers {
                let ptr = unsafe { new_py_str_hashed(py, name)? };
                hhashes.push(unsafe { ffi::PyObject_Hash(ptr) });
                hkeys.push(unsafe { py_from_owned_ptr(py, ptr) });
            }
            self.dict_template =
                Some(unsafe { new_row_template(py, hkeys.iter().map(Py::as_ptr))? });
            self.header_keys = hkeys;
            self.header_hashes = hhashes;
        }
        self.need_header = false;
        Ok(())
    }

    #[inline(always)]
    fn active_keys(&self) -> &[Py<PyAny>] {
        if self.projection.is_some() {
            &self.proj_keys
        } else {
            &self.header_keys
        }
    }

    #[inline(always)]
    fn active_hashes(&self) -> &[ffi::Py_hash_t] {
        if self.projection.is_some() {
            &self.proj_hashes
        } else {
            &self.header_hashes
        }
    }

    #[inline]
    fn limit_reached(&self) -> bool {
        matches!(self.limit, Some(lim) if self.emitted >= lim)
    }

    fn visit(&self, visit: &PyVisit<'_>) -> Result<(), PyTraverseError> {
        if let Some(casts) = &self.compiled_casts {
            for cast in casts {
                if let CompiledCast::Custom(func) = cast {
                    visit.call(func)?;
                }
            }
        }
        for key in &self.header_keys {
            visit.call(key)?;
        }
        for key in &self.proj_keys {
            visit.call(key)?;
        }
        if let Some(template) = &self.dict_template {
            visit.call(template)?;
        }
        Ok(())
    }

    fn clear(&mut self) {
        self.compiled_casts = None;
        self.header_keys.clear();
        self.header_hashes.clear();
        self.proj_keys.clear();
        self.proj_hashes.clear();
        self.dict_template = None;
        self.frozen_dict = None;
    }
}

struct StreamBatchSink<'a, 'py> {
    source_is_ascii: bool,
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
            source_is_ascii: false,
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
        unsafe {
            cast_cell_with(self.py, bytes, quoted, self.state.cast_auto, |s| {
                new_field_str(self.py, s, self.source_is_ascii)
            })
        }
    }

    fn scan_block_prefix<const COMPLETE: bool>(
        &mut self,
        data: &[u8],
        cfg: crate::core::scanner::ScanConfig<'_>,
    ) -> PyResult<usize> {
        if data.len() < 128 * 1024
            || self.state.need_header
            || self.state.compiled_casts.is_some()
            || self.state.projection.is_some()
            || self.state.limit.is_some()
            || (self.state.physical_lines.is_some() && self.state.has_header)
            || !cfg.standard_newline
            || cfg.delim.len() != 1
            || matches!(cfg.delim[0], b'"' | b'\r' | b'\n')
        {
            return Ok(0);
        }
        let lines = self
            .state
            .physical_lines
            .as_mut()
            .map(|n| (&mut n.total, &mut n.batch));
        let (consumed, mut rows) = crate::py_parse::row_blocks::stream_batch::<COMPLETE>(
            self.py,
            data,
            cfg,
            self.state.cast_auto,
            self.state.frozen,
            self.state.frozen_dict.as_ref(),
            &self.state.header_keys,
            self.state.dict_template.as_ref(),
            lines,
        )?;
        self.state.emitted += rows.items.len();
        self.rows.items.append(&mut rows.items);
        Ok(consumed)
    }

    fn scan_buffer<const LINES: bool>(
        &mut self,
        data: &[u8],
        cfg: crate::core::scanner::ScanConfig<'_>,
    ) -> PyResult<()> {
        let consumed = self.scan_block_prefix::<true>(data, cfg)?;
        if consumed == data.len() {
            return Ok(());
        }
        if LINES {
            crate::core::scanner::scan_csv_keep_empty(&data[consumed..], cfg, self)
        } else {
            crate::core::scanner::scan_csv(&data[consumed..], cfg, self)
        }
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

    fn scan_prefix(
        &mut self,
        data: &[u8],
        cfg: crate::core::scanner::ScanConfig<'_>,
    ) -> PyResult<usize> {
        // CSV readers keep physical line counts in the producer. Use its
        // verified prefix directly and avoid the splitter's second quote walk.
        if self.state.physical_lines.is_some() {
            self.scan_block_prefix::<false>(data, cfg)
        } else {
            Ok(0)
        }
    }

    fn scan_complete(
        &mut self,
        data: &[u8],
        cfg: crate::core::scanner::ScanConfig<'_>,
    ) -> PyResult<()> {
        self.scan_buffer::<false>(data, cfg)
    }

    fn scan_complete_keep_empty(
        &mut self,
        data: &[u8],
        cfg: crate::core::scanner::ScanConfig<'_>,
    ) -> PyResult<()> {
        self.scan_buffer::<true>(data, cfg)
    }

    fn prepare_chunk(&mut self, data: &[u8]) {
        self.source_is_ascii = data.len() >= 4096
            && self.state.compiled_casts.is_none()
            && self.state.limit.is_none()
            && data.is_ascii();
    }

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
        if self.state.projection.is_some() {
            self.cur_cells.items.clear();
            self.cur_cells
                .items
                .resize(self.state.headers.len(), std::ptr::null_mut());
        } else if let Some(template) = &self.state.dict_template {
            let d = unsafe { ffi::PyDict_Copy(template.as_ptr()) };
            if d.is_null() {
                return Err(PyErr::fetch(self.py));
            }
            self.cur_dict = d;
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
        if self.state.projection.is_some() {
            self.cur_cells.items[col] = val;
        } else if self.state.dict_template.is_some() {
            let key = self.state.header_keys[col].as_ptr();
            let rc = unsafe { ffi::PyDict_SetItem(self.cur_dict, key, val) };
            unsafe { ffi::Py_DECREF(val) };
            if rc != 0 {
                return Err(PyErr::fetch(self.py));
            }
        } else {
            self.cur_cells.push(val);
        }
        Ok(())
    }

    fn count_embedded_lines(&mut self, record: &[u8]) {
        if let Some(lines) = &mut self.state.physical_lines {
            lines.total += crate::core::scanner::embedded_lines(record);
        }
    }

    #[inline(always)]
    fn end_row(&mut self, cols_seen: usize) -> PyResult<Control> {
        if self.state.need_header {
            let hdrs = std::mem::take(&mut self.header_buf);
            self.state.init_headers(self.py, hdrs)?;
            return Ok(Control::Continue);
        }

        if let Some(ref proj) = self.state.projection {
            let d = unsafe { ffi::PyDict_New() };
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
            let row = if let Some(ref fd) = self.state.frozen_dict {
                unsafe { fd.freeze_dict(self.py, d)? }
            } else {
                d
            };
            self.rows.push(row);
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
            let row = if let Some(ref fd) = self.state.frozen_dict {
                unsafe { fd.freeze_dict(self.py, d)? }
            } else {
                d
            };
            self.rows.push(row);
        } else if self.state.frozen {
            let tuple = unsafe { drain_to_py_tuple_ptr(&mut self.cur_cells, self.py)? };
            self.rows.push(tuple);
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

        if let Some(lines) = &mut self.state.physical_lines {
            lines.total += 1;
            lines.batch.push(lines.total);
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

#[inline]
fn push_chunk_obj(
    splitter: &mut StreamSplitter,
    sink: &mut StreamBatchSink<'_, '_>,
    chunk_obj: &Bound<'_, PyAny>,
) -> PyResult<bool> {
    if let Ok(s) = chunk_obj.cast::<PyString>() {
        let cow = py_str_as_bytes(s)?;
        if cow.is_empty() {
            return Ok(true);
        }
        splitter.push_chunk(cow.as_ref(), sink)?;
        return Ok(false);
    }
    let buf = extract_buffer_bytes(chunk_obj)?;
    // `extract_buffer_bytes` already copies bytearrays and writable buffers; also copy readonly
    // views when callbacks or free-threaded mutators could touch the underlying backing store.
    if !buf.is_immutable() && (is_free_threaded() || sink.state.compiled_casts.is_some()) {
        let owned = buf.as_slice().to_vec();
        drop(buf);
        if owned.is_empty() {
            return Ok(true);
        }
        splitter.push_chunk(&owned, sink)?;
        return Ok(false);
    }
    let slice = buf.as_slice();
    if slice.is_empty() {
        return Ok(true);
    }
    splitter.push_chunk(slice, sink)?;
    Ok(false)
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

// Safety: `SyncSource::InMemory` only holds raw pointers into pinned immutable `PyBytes`/`PyString`
// owners kept alive inside `_owner`; all mutable state is serialized behind `LockedState`.
unsafe impl Send for SyncSource {}
unsafe impl Sync for SyncSource {}

struct StreamReaderInner {
    fast: Option<BlockStreamConsumer>,
    // Keeps pinned PyBytes/PyString alive while `fast`'s background thread reads from it.
    // `close()` and `Drop` always join `fast` before clearing `fast_owner`.
    fast_owner: Option<Py<PyAny>>,
    source: SyncSource,
    read_buf: Vec<u8>,
    splitter: StreamSplitter,
    state: StreamParseState,
    batch: Option<Py<PyAny>>,
    batch_len: usize,
    cursor: usize,
    finished: bool,
}

impl Drop for StreamReaderInner {
    fn drop(&mut self) {
        self.close();
    }
}

impl StreamReaderInner {
    fn close(&mut self) {
        self.finished = true;
        if let Some(ref mut fast) = self.fast {
            fast.close();
        }
        self.fast = None;
        self.fast_owner = None;
        self.source = SyncSource::Done;
        self.read_buf.clear();
        self.read_buf.shrink_to_fit();
        self.batch = None;
        self.batch_len = 0;
        self.cursor = 0;
    }

    fn clear(&mut self) {
        self.close();
        self.state.clear();
    }

    fn visit(&self, visit: &PyVisit<'_>) -> Result<(), PyTraverseError> {
        if let Some(ref fast) = self.fast {
            fast.visit(visit)?;
        }
        if let Some(ref owner) = self.fast_owner {
            visit.call(owner)?;
        }
        match &self.source {
            SyncSource::InMemory { _owner, .. } => visit.call(_owner)?,
            SyncSource::PyRead { reader, .. } => visit.call(reader)?,
            SyncSource::PyIter(iter) => visit.call(iter)?,
            SyncSource::OwnedBytes { .. } | SyncSource::File(_) | SyncSource::Done => {}
        }
        if let Some(batch) = &self.batch {
            visit.call(batch)?;
        }
        self.state.visit(visit)
    }

    /// Non-blocking fast path: never releases the GIL and never invokes user Python code.
    #[inline(always)]
    fn try_next_fast_nonblocking(&mut self, py: Python<'_>) -> PyResult<FastRowStep> {
        let Some(ref mut fast) = self.fast else {
            return Ok(FastRowStep::NeedBlock);
        };
        if self.finished || self.state.limit_reached() {
            self.close();
            return Ok(FastRowStep::Eof);
        }
        if !self.state.need_header {
            let ptr = fast.next_row_ptr(
                py,
                self.state.has_header,
                self.state.frozen,
                self.state.frozen_dict.as_ref(),
                self.state.active_keys(),
                self.state.active_hashes(),
                self.state.dict_template.as_ref(),
            )?;
            if !ptr.is_null() {
                self.state.emitted += 1;
                return Ok(FastRowStep::Row(ptr));
            }
        }
        self.try_next_fast_refill(py)
    }

    #[cold]
    fn try_next_fast_refill(&mut self, py: Python<'_>) -> PyResult<FastRowStep> {
        loop {
            if self.state.has_header && self.state.need_header {
                let fast = self.fast.as_mut().unwrap();
                if let Some(hdrs) = fast.try_take_header() {
                    self.state.init_headers(py, hdrs)?;
                    let ptr = self.fast.as_mut().unwrap().next_row_ptr(
                        py,
                        self.state.has_header,
                        self.state.frozen,
                        self.state.frozen_dict.as_ref(),
                        self.state.active_keys(),
                        self.state.active_hashes(),
                        self.state.dict_template.as_ref(),
                    )?;
                    if !ptr.is_null() {
                        self.state.emitted += 1;
                        return Ok(FastRowStep::Row(ptr));
                    }
                }
            } else if self.fast.as_ref().unwrap().has_buffered_row() {
                let ptr = self.fast.as_mut().unwrap().next_row_ptr(
                    py,
                    self.state.has_header,
                    self.state.frozen,
                    self.state.frozen_dict.as_ref(),
                    self.state.active_keys(),
                    self.state.active_hashes(),
                    self.state.dict_template.as_ref(),
                )?;
                if !ptr.is_null() {
                    self.state.emitted += 1;
                    return Ok(FastRowStep::Row(ptr));
                }
            }
            let pull = self.fast.as_mut().unwrap().try_pull_block();
            match pull {
                Ok(true) => continue,
                Ok(false) => {
                    self.close();
                    return Ok(FastRowStep::Eof);
                }
                Err(Some(err)) => {
                    self.close();
                    return Err(err);
                }
                Err(None) => return Ok(FastRowStep::NeedBlock),
            }
        }
    }

    /// Blocking fast path (runs under `LockedState::lock`, may release GIL while waiting for I/O).
    fn next_fast_blocking(
        &mut self,
        py: Python<'_>,
        closed: &AtomicBool,
    ) -> PyResult<Option<Py<PyAny>>> {
        loop {
            if self.finished || closed.load(Ordering::Acquire) || self.state.limit_reached() {
                self.close();
                return Ok(None);
            }
            match self.try_next_fast_nonblocking(py)? {
                FastRowStep::Row(ptr) => return Ok(Some(unsafe { py_from_owned_ptr(py, ptr) })),
                FastRowStep::Eof => return Ok(None),
                FastRowStep::NeedBlock => {}
            }
            let Some(ref mut fast) = self.fast else {
                return Ok(None);
            };
            if !fast.wait_pull_block(py)? {
                self.close();
                return Ok(None);
            }
        }
    }

    fn pull_next_batch(&mut self, py: Python<'_>, closed: &AtomicBool) -> PyResult<bool> {
        while !self.finished && !closed.load(Ordering::Acquire) && !self.state.limit_reached() {
            if let Some(lines) = &mut self.state.physical_lines {
                lines.batch.clear();
            }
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
                    if self.read_buf.len() < STREAM_CHUNK_SIZE {
                        self.read_buf.resize(STREAM_CHUNK_SIZE, 0);
                    }
                    let buf = &mut self.read_buf[..STREAM_CHUNK_SIZE];
                    let n = py.detach(|| reader.read(buf)).map_err(PyErr::from)?;
                    if closed.load(Ordering::Acquire) {
                        drop(sink);
                        self.close();
                        return Ok(false);
                    }
                    if n == 0 {
                        true
                    } else {
                        self.splitter.push_chunk(&self.read_buf[..n], &mut sink)?;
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
                            Err(err) if err.is_instance_of::<PyTypeError>(py) => {
                                *accepts_size = false;
                                bound_reader.call_method0("read")?
                            }
                            Err(err) => return Err(err),
                        }
                    } else {
                        bound_reader.call_method0("read")?
                    };
                    if closed.load(Ordering::Acquire) {
                        drop(sink);
                        self.close();
                        return Ok(false);
                    }
                    if chunk_obj.is_none() {
                        true
                    } else {
                        push_chunk_obj(&mut self.splitter, &mut sink, &chunk_obj)?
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
                        if closed.load(Ordering::Acquire) {
                            drop(sink);
                            self.close();
                            return Ok(false);
                        }
                        // Iterators can yield empty chunks without signaling EOF.
                        let _ = push_chunk_obj(&mut self.splitter, &mut sink, &chunk_obj)?;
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
            drop(sink);
            if closed.load(Ordering::Acquire) {
                self.close();
                return Ok(false);
            }
            let n = list.bind(py).len()?;
            if n > 0 {
                self.batch = Some(list);
                self.batch_len = n;
                self.cursor = 0;
                return Ok(true);
            }
        }
        self.close();
        Ok(false)
    }
}

#[pyclass(frozen)]
pub struct StreamReader {
    state: LockedState<StreamReaderInner>,
    line_num: AtomicUsize,
    closed: AtomicBool,
}

#[pymethods]
impl StreamReader {
    fn __iter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    fn __next__(&self, py: Python<'_>) -> PyResult<Option<Py<PyAny>>> {
        if !is_free_threaded() && !self.closed.load(Ordering::Relaxed) && !self.state.is_busy() {
            // Safety: GIL is held (`py: Python<'_>`), `!is_busy()` guarantees no thread holds
            // the lock or is inside `py.detach`, and `try_next_fast_nonblocking` never detaches
            // or invokes user Python callbacks.
            let inner = unsafe { self.state.get_mut_unchecked() };
            match inner.try_next_fast_nonblocking(py)? {
                FastRowStep::Row(ptr) => return Ok(Some(unsafe { py_from_owned_ptr(py, ptr) })),
                FastRowStep::Eof => return Ok(None),
                FastRowStep::NeedBlock => {}
            }
        }
        self.next_slow(py)
    }

    #[cold]
    fn next_slow(&self, py: Python<'_>) -> PyResult<Option<Py<PyAny>>> {
        if self.closed.load(Ordering::Acquire) {
            return Ok(None);
        }
        let mut inner = self.state.lock(py, "StreamReader")?;
        if self.closed.load(Ordering::Acquire) {
            inner.close();
            return Ok(None);
        }
        if inner.fast.is_some() {
            return inner.next_fast_blocking(py, &self.closed);
        }
        if inner.cursor >= inner.batch_len && !inner.pull_next_batch(py, &self.closed)? {
            return Ok(None);
        }
        if self.closed.load(Ordering::Acquire) {
            inner.close();
            return Ok(None);
        }
        let batch_obj = inner
            .batch
            .as_ref()
            .ok_or_else(|| PyRuntimeError::new_err("missing stream batch"))?;
        let ptr = unsafe {
            ffi::PyList_GetItem(batch_obj.bind(py).as_ptr(), inner.cursor as ffi::Py_ssize_t)
        };
        if ptr.is_null() {
            return Err(PyErr::fetch(py));
        }
        if let Some(lines) = &inner.state.physical_lines {
            self.line_num
                .store(lines.batch[inner.cursor], Ordering::Relaxed);
        }
        inner.cursor += 1;
        let item = unsafe { py_from_borrowed_ptr(py, ptr) };
        if inner.cursor >= inner.batch_len {
            inner.batch = None;
        }
        Ok(Some(item))
    }

    #[getter]
    fn line_num(&self) -> usize {
        self.line_num.load(Ordering::Relaxed)
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        if let Some(mut inner) = self.state.try_lock() {
            inner.close();
        }
    }

    fn __enter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    #[pyo3(signature = (_exc_type=None, _exc_val=None, _exc_tb=None))]
    fn __exit__(
        &self,
        _exc_type: Option<&Bound<'_, PyAny>>,
        _exc_val: Option<&Bound<'_, PyAny>>,
        _exc_tb: Option<&Bound<'_, PyAny>>,
    ) {
        self.close();
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        if let Some(inner) = self.state.try_lock() {
            inner.visit(&visit)?;
        }
        Ok(())
    }

    fn __clear__(&self) {
        self.closed.store(true, Ordering::Release);
        if let Some(mut inner) = self.state.try_lock() {
            inner.clear();
        }
    }
}

struct AsyncStreamFeedInner {
    splitter: StreamSplitter,
    state: StreamParseState,
    finished: bool,
}

#[pyclass(frozen)]
pub struct AsyncStreamFeed {
    inner: LockedState<AsyncStreamFeedInner>,
    limit_reached: AtomicBool,
}

#[pymethods]
impl AsyncStreamFeed {
    fn feed(&self, py: Python<'_>, chunk: &Bound<'_, PyAny>) -> PyResult<Py<PyAny>> {
        if self.limit_reached.load(Ordering::Acquire) {
            return Ok(PyList::empty(py).into_any().unbind());
        }
        let mut inner = self.inner.lock(py, "AsyncStreamFeed")?;
        if inner.finished || inner.state.limit_reached() {
            self.limit_reached.store(true, Ordering::Release);
            return Ok(PyList::empty(py).into_any().unbind());
        }
        let AsyncStreamFeedInner {
            splitter, state, ..
        } = &mut *inner;
        let mut sink = StreamBatchSink::new(py, state);
        let _ = push_chunk_obj(splitter, &mut sink, chunk)?;
        if sink.state.limit_reached() {
            self.limit_reached.store(true, Ordering::Release);
        }
        sink.take_rows()
    }

    fn finish(&self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        let mut inner = self.inner.lock(py, "AsyncStreamFeed")?;
        if inner.finished || inner.state.limit_reached() {
            inner.finished = true;
            self.limit_reached.store(true, Ordering::Release);
            return Ok(PyList::empty(py).into_any().unbind());
        }
        inner.finished = true;
        let AsyncStreamFeedInner {
            splitter, state, ..
        } = &mut *inner;
        let mut sink = StreamBatchSink::new(py, state);
        splitter.finish(&mut sink)?;
        if sink.state.limit_reached() {
            self.limit_reached.store(true, Ordering::Release);
        }
        sink.take_rows()
    }

    #[getter]
    fn limit_reached(&self) -> bool {
        self.limit_reached.load(Ordering::Acquire)
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        if let Some(inner) = self.inner.try_lock() {
            inner.state.visit(&visit)?;
        }
        Ok(())
    }

    fn __clear__(&self) {
        if let Some(mut inner) = self.inner.try_lock() {
            inner.finished = true;
            inner.state.clear();
        }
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
    frozen: bool,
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
        frozen,
    )?;
    Ok((splitter, state))
}

fn detect_sync_mode(py: Python<'_>, source: &Bound<'_, PyAny>) -> PyResult<&'static str> {
    if source.is_instance_of::<PyString>() {
        return Ok("str");
    }
    if source.is_instance_of::<PyBytes>()
        || source.is_instance_of::<PyByteArray>()
        || source.is_instance_of::<PyMemoryView>()
    {
        return Ok("bytes");
    }
    if source.is_instance_of::<PyDict>() {
        return Err(PyTypeError::new_err("Incompatible format!"));
    }
    let os_mod = py.import("os")?;
    let path_like = os_mod.getattr("PathLike")?;
    if source.is_instance(&path_like)? {
        return Ok("path");
    }
    if source.is_instance_of::<PyMapping>() {
        return Err(PyTypeError::new_err("Incompatible format!"));
    }
    if let Some(read_fn) = source.getattr_opt("read")?
        && read_fn.is_callable()
    {
        return Ok("read");
    }
    let iter_ptr = unsafe { ffi::PyObject_GetIter(source.as_ptr()) };
    if !iter_ptr.is_null() {
        unsafe { ffi::Py_DECREF(iter_ptr) };
        return Ok("iter");
    }
    unsafe { ffi::PyErr_Clear() };
    if extract_buffer_bytes(source).is_ok() {
        return Ok("bytes");
    }
    Err(PyTypeError::new_err("Incompatible format!"))
}

fn is_standard_stream_config(delimiter: Option<&str>, newline: Option<&str>) -> bool {
    let delim_ok = match delimiter.filter(|s| !s.is_empty()) {
        None => true,
        Some(d) => {
            let b = d.as_bytes();
            b.len() == 1 && !matches!(b[0], b'"' | b'\r' | b'\n')
        }
    };
    let nl_ok = match newline.filter(|s| !s.is_empty()) {
        None => true,
        Some(n) => matches!(n.as_bytes(), b"\n" | b"\r\n" | b"\r"),
    };
    delim_ok && nl_ok
}

#[pyfunction]
#[pyo3(signature = (source, *, mode="auto", delimiter=None, newline=None, header=None, cast=None, columns=None, skip=0, limit=None, preserve_empty=false, strip_bom=true, frozen=false))]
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
    frozen: bool,
) -> PyResult<StreamReader> {
    let resolved_mode = if mode == "auto" {
        detect_sync_mode(py, source)?
    } else {
        mode
    };
    let (splitter, mut state) = build_stream_components(
        py, delimiter, newline, header, cast, columns, skip, limit, frozen,
    )?;
    if preserve_empty {
        state.physical_lines = Some(PhysicalLines::default());
    }
    let splitter = splitter.with_stdlib_compat(preserve_empty, strip_bom);

    let finished = state.limit_reached();
    let can_use_fast = !cfg!(target_arch = "wasm32")
        && !finished
        && !preserve_empty
        && state.compiled_casts.is_none()
        && state.limit.is_none_or(|l| l > 64)
        && is_standard_stream_config(delimiter, newline);

    let make_producer_cfg = |state: &StreamParseState| ProducerConfig {
        delimiter: delimiter
            .filter(|s| !s.is_empty())
            .map(|s| s.as_bytes().to_vec()),
        newline: newline
            .filter(|s| !s.is_empty())
            .map(|s| s.as_bytes().to_vec()),
        skip: usize::try_from(skip.max(0)).unwrap_or(0),
        strip_bom,
        need_header: state.need_header,
        header_width: (!state.need_header && state.has_header && state.requested_columns.is_none())
            .then_some(state.header_keys.len()),
        cast_auto: state.cast_auto,
        requested_columns: state.requested_columns.clone(),
        explicit_headers: (!state.need_header
            && state.has_header
            && state.requested_columns.is_some())
        .then(|| state.headers.clone()),
    };

    let mut fast: Option<BlockStreamConsumer> = None;
    let mut fast_owner: Option<Py<PyAny>> = None;
    let sync_source = if finished {
        SyncSource::Done
    } else {
        match resolved_mode {
            "str" => {
                let s = source.cast::<PyString>()?;
                let cow = py_str_as_bytes(s)?;
                match cow {
                    std::borrow::Cow::Borrowed(slice) => {
                        if can_use_fast && slice.len() >= 64 * 1024 {
                            fast = Some(BlockStreamConsumer::spawn(
                                py,
                                BlockStreamSource::Borrowed {
                                    ptr: slice.as_ptr().addr(),
                                    len: slice.len(),
                                    offset: 0,
                                },
                                make_producer_cfg(&state),
                            )?);
                            fast_owner = Some(source.clone().unbind());
                            SyncSource::Done
                        } else {
                            SyncSource::InMemory {
                                _owner: source.clone().unbind(),
                                ptr: slice.as_ptr(),
                                len: slice.len(),
                                offset: 0,
                            }
                        }
                    }
                    std::borrow::Cow::Owned(vec) => {
                        if can_use_fast && vec.len() >= 64 * 1024 {
                            fast = Some(BlockStreamConsumer::spawn(
                                py,
                                BlockStreamSource::Owned {
                                    data: vec,
                                    offset: 0,
                                },
                                make_producer_cfg(&state),
                            )?);
                            SyncSource::Done
                        } else {
                            SyncSource::OwnedBytes {
                                data: vec,
                                offset: 0,
                            }
                        }
                    }
                }
            }
            "bytes" => match extract_buffer_bytes(source)? {
                VecOrBorrowed::PyBytes { ptr, len } => {
                    if can_use_fast && len >= 64 * 1024 {
                        fast = Some(BlockStreamConsumer::spawn(
                            py,
                            BlockStreamSource::Borrowed {
                                ptr: ptr.addr(),
                                len,
                                offset: 0,
                            },
                            make_producer_cfg(&state),
                        )?);
                        fast_owner = Some(source.clone().unbind());
                        SyncSource::Done
                    } else {
                        SyncSource::InMemory {
                            _owner: source.clone().unbind(),
                            ptr,
                            len,
                            offset: 0,
                        }
                    }
                }
                VecOrBorrowed::Owned(data) => {
                    if can_use_fast && data.len() >= 64 * 1024 {
                        fast = Some(BlockStreamConsumer::spawn(
                            py,
                            BlockStreamSource::Owned { data, offset: 0 },
                            make_producer_cfg(&state),
                        )?);
                        SyncSource::Done
                    } else {
                        SyncSource::OwnedBytes { data, offset: 0 }
                    }
                }
                buf @ VecOrBorrowed::Buffer { .. } => {
                    let data = buf.as_slice().to_vec();
                    if can_use_fast && data.len() >= 64 * 1024 {
                        fast = Some(BlockStreamConsumer::spawn(
                            py,
                            BlockStreamSource::Owned { data, offset: 0 },
                            make_producer_cfg(&state),
                        )?);
                        SyncSource::Done
                    } else {
                        SyncSource::OwnedBytes { data, offset: 0 }
                    }
                }
            },
            "path" => {
                let path: PathBuf = source.extract()?;
                let file = File::open(&path).map_err(PyErr::from)?;
                if can_use_fast {
                    fast = Some(BlockStreamConsumer::spawn(
                        py,
                        BlockStreamSource::File(file),
                        make_producer_cfg(&state),
                    )?);
                    SyncSource::Done
                } else {
                    SyncSource::File(BufReader::with_capacity(STREAM_CHUNK_SIZE, file))
                }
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
                return Err(PyValueError::new_err(format!(
                    "Invalid stream mode: {resolved_mode}"
                )));
            }
        }
    };

    Ok(StreamReader {
        state: LockedState::new(StreamReaderInner {
            fast,
            fast_owner,
            source: sync_source,
            read_buf: Vec::new(),
            splitter,
            state,
            batch: None,
            batch_len: 0,
            cursor: 0,
            finished,
        }),
        line_num: AtomicUsize::new(0),
        closed: AtomicBool::new(finished),
    })
}

#[pyfunction]
#[pyo3(signature = (*, delimiter=None, newline=None, header=None, cast=None, columns=None, skip=0, limit=None, frozen=false))]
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
    frozen: bool,
) -> PyResult<AsyncStreamFeed> {
    let (splitter, state) = build_stream_components(
        py, delimiter, newline, header, cast, columns, skip, limit, frozen,
    )?;
    let finished = state.limit_reached();
    Ok(AsyncStreamFeed {
        inner: LockedState::new(AsyncStreamFeedInner {
            splitter,
            state,
            finished,
        }),
        limit_reached: AtomicBool::new(finished),
    })
}
