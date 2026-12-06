use std::thread;

use super::worker_strings::{SourcePartition, WorkerStrings};

use super::{ColStorage, ColumnarSink, HeaderMode, StringColumn, field_bucket};
use crate::core::cast::{AutoCast, autocast_unquoted};
use crate::core::scanner::{Control, RowSink, ScanConfig, scan_csv};
use crate::py_parse::{new_py_bool, new_py_f64, new_py_i64, new_py_none, set_seq_item_unchecked};
use crate::py_util::{new_field_str, new_py_str};
use pyo3::{ffi, prelude::*};

impl ColumnarSink {
    pub(super) fn scan_immutable(&mut self, data: &[u8], cfg: ScanConfig<'_>) {
        const MIN_PER_WORKER: usize = 1024 * 1024;
        // Large partitions can occupy additional cores without multiplying threads on small calls.
        let cap = (data.len() / (8 * MIN_PER_WORKER)).clamp(8, 12);
        let max_workers = (data.len() / MIN_PER_WORKER).min(cap);
        if max_workers >= 2
            && self.has_header
            && self.requested_columns.is_none()
            && self.limit.is_none()
            && cfg.standard_newline
            && cfg.delim.len() == 1
            && !matches!(cfg.delim[0], b'"' | b'\n' | b'\r')
        {
            let workers = thread::available_parallelism()
                .map(usize::from)
                .unwrap_or(1)
                .min(max_workers);
            if workers >= 2 && self.scan_chunks(data, cfg, 32 * 1024, workers) {
                return;
            }
        }
        let _ = scan_csv(data, cfg, self);
    }

    fn scan_chunks(
        &mut self,
        data: &[u8],
        cfg: ScanConfig<'_>,
        sample: usize,
        workers: usize,
    ) -> bool {
        let Some(sample_end) = next_line_end(data, sample) else {
            return false;
        };
        // A physical newline can be part of a quoted field. Parse the prefix
        // separately so a speculative cut can never mutate the fallback state.
        let header = if self.need_header {
            HeaderMode::Auto
        } else {
            HeaderMode::Explicit(self.headers.clone())
        };
        let mut prefix = ColumnarSink::new(header, self.cast_auto, None, None);
        let _ = scan_csv(&data[..sample_end], cfg, &mut prefix);
        if prefix.open_quote_at_eof || prefix.need_header {
            return false;
        }
        *self = prefix;
        let tail = &data[sample_end..];
        let chunks = physical_chunks(tail, workers);
        if chunks.len() > 1 && self.cols.iter().all(ColStorage::can_partition) {
            let columns = &self.cols;
            let row_width: usize = columns.iter().map(ColStorage::native_width).sum();
            let repeated: Vec<_> = columns
                .iter()
                .map(|col| match col {
                    // A short prefix has fewer opportunities to see a repeated name.
                    ColStorage::Str(strings) => repeated_cardinality(strings.values(), 16),
                    _ => None,
                })
                .collect();
            let repeated = repeated.as_slice();
            let uses_source = columns
                .iter()
                .zip(repeated)
                .any(|(col, distinct)| matches!(col, ColStorage::Str(_)) && distinct.is_none());
            let parts = thread::scope(|scope| {
                let mut handles = Vec::with_capacity(chunks.len());
                for (i, &bytes) in chunks.iter().enumerate() {
                    let last = i + 1 == chunks.len();
                    let handle = thread::Builder::new().spawn_scoped(scope, move || {
                        // LF count is only a capacity hint. Embedded or blank
                        // lines cannot cause disproportionate preallocation.
                        let rows = (memchr::memchr_iter(b'\n', bytes).count() + 1)
                            .min(bytes.len().saturating_mul(2) / row_width.max(1));
                        let partition = SourcePartition {
                            // Addresses only classify scanner fields. Materialization
                            // indexes the original, live source slice by offset.
                            address: bytes.as_ptr() as usize,
                            offset: bytes.as_ptr() as usize - data.as_ptr() as usize,
                            length: bytes.len(),
                            ascii: uses_source && bytes.is_ascii(),
                        };
                        let cols = columns
                            .iter()
                            .zip(repeated)
                            .map(|(c, &distinct)| c.empty_partition(rows, distinct, partition))
                            .collect();
                        let mut sink = UniformPartition {
                            cols,
                            open_quote: false,
                        };
                        scan_csv(bytes, cfg, &mut sink).ok()?;
                        (last || !sink.open_quote).then_some(sink.cols)
                    });
                    match handle {
                        Ok(handle) => handles.push(handle),
                        Err(_) => break,
                    }
                }
                // Join even after an invalid cut or worker failure. Unjoined
                // worker panics would otherwise be rethrown by thread::scope.
                let mut complete = handles.len() == chunks.len();
                let mut parts = Vec::with_capacity(handles.len());
                for handle in handles {
                    let Some(part) = handle.join().ok().flatten() else {
                        complete = false;
                        parts.clear();
                        continue;
                    };
                    if complete {
                        parts.push(part);
                    }
                }
                complete.then_some(parts)
            });
            if let Some(parts) = parts {
                self.parts = parts;
                return true;
            }
        }
        let _ = scan_csv(tail, cfg, self);
        true
    }
}

// A partition starts with the types observed in the prefix. On the first
// promotion, the shared serial sink must replay the tail in source order.
struct UniformPartition {
    cols: Vec<ColStorage>,
    open_quote: bool,
}

impl RowSink for UniformPartition {
    type Error = ();
    fn need_header(&self) -> bool {
        false
    }
    fn keep_col(&self, col: usize) -> bool {
        col < self.cols.len()
    }
    fn max_keep_col(&self) -> Option<usize> {
        self.cols.len().checked_sub(1)
    }
    fn begin_row(&mut self) -> Result<(), ()> {
        Ok(())
    }
    fn unclosed_quote(&mut self) {
        self.open_quote = true;
    }

    #[inline]
    fn cell(&mut self, col: usize, bytes: &[u8], quoted: bool) -> Result<(), ()> {
        let column = &mut self.cols[col];
        if let ColStorage::Str(strings) = column {
            strings.push(bytes);
            return Ok(());
        }
        if quoted {
            return Err(());
        }
        match (column, autocast_unquoted(bytes)) {
            (ColStorage::Int(values), AutoCast::Int(n)) => values.push(n),
            (ColStorage::Float(values), AutoCast::Float(n)) => values.push(n),
            (ColStorage::Float(values), AutoCast::Int(n))
                if n.unsigned_abs() <= super::MAX_SAFE_INTEGER =>
            {
                values.push(n as f64)
            }
            (ColStorage::Bool(values), AutoCast::Bool(b)) => values.push(u8::from(b)),
            _ => return Err(()),
        }
        Ok(())
    }

    fn end_row(&mut self, width: usize) -> Result<Control, ()> {
        for col in self.cols.iter_mut().skip(width) {
            let ColStorage::Str(strings) = col else {
                return Err(());
            };
            strings.push_none();
        }
        Ok(Control::Continue)
    }
}

fn next_line_end(data: &[u8], from: usize) -> Option<usize> {
    let pos = from + memchr::memchr2(b'\r', b'\n', data.get(from..)?)?;
    let end = pos + 1 + usize::from(data[pos] == b'\r' && data.get(pos + 1) == Some(&b'\n'));
    (end < data.len()).then_some(end)
}

fn physical_chunks(data: &[u8], workers: usize) -> Vec<&[u8]> {
    let mut chunks = Vec::with_capacity(workers);
    let size = data.len().div_ceil(workers);
    let mut start = 0;
    for i in 1..workers {
        let target = size * i;
        if target > start
            && let Some(end) = next_line_end(data, target)
        {
            chunks.push(&data[start..end]);
            start = end;
        }
    }
    chunks.push(&data[start..]);
    chunks
}

impl ColStorage {
    fn can_partition(&self) -> bool {
        matches!(
            self,
            Self::Int(_) | Self::Float(_) | Self::Bool(_) | Self::Str(_)
        )
    }

    fn native_width(&self) -> usize {
        match self {
            Self::Int(_) | Self::Float(_) => 8,
            Self::Bool(_) => 1,
            Self::Str(_) => std::mem::size_of::<usize>(),
            _ => unreachable!("only uniform columns can be partitioned"),
        }
    }

    fn empty_partition(
        &self,
        rows: usize,
        distinct: Option<usize>,
        partition: SourcePartition,
    ) -> Self {
        match self {
            Self::Int(_) => Self::Int(Vec::with_capacity(rows)),
            Self::Float(_) => Self::Float(Vec::with_capacity(rows)),
            Self::Bool(_) => Self::Bool(Vec::with_capacity(rows)),
            Self::Str(_) => Self::Str(StringColumn {
                worker: Some(Box::new(WorkerStrings::new(rows, distinct, partition))),
                bytes: Vec::new(),
                ends: Vec::new(),
            }),
            _ => unreachable!("only uniform columns can be partitioned"),
        }
    }

    pub(super) fn finish_uniform<'py>(
        self,
        py: Python<'py>,
        parts: &mut [std::vec::IntoIter<Self>],
        source: &[u8],
        packed: bool,
        frozen: bool,
        array_ctor: &mut Option<Bound<'py, PyAny>>,
    ) -> PyResult<*mut ffi::PyObject> {
        let len = self.uniform_len()
            + parts
                .iter()
                .map(|p| p.as_slice()[0].uniform_len())
                .sum::<usize>();
        let typecode = if packed {
            match &self {
                Self::Int(_) => Some("q"),
                Self::Float(_) => Some("d"),
                _ => None,
            }
        } else {
            None
        };
        if parts.is_empty()
            && len >= 2048
            && let Self::Str(strings) = &self
            && let Some(distinct) = repeated_cardinality(strings.values(), 8)
        {
            return if distinct <= 16 {
                materialize_repeated::<64>(py, len, strings.values(), frozen)
            } else {
                materialize_repeated::<0>(py, len, strings.values(), frozen)
            };
        }
        let columns = std::iter::once(self).chain(parts.iter_mut().map(|p| p.next().unwrap()));
        if let Some(typecode) = typecode {
            let bytes = len
                .checked_mul(8)
                .filter(|&n| n <= isize::MAX as usize)
                .ok_or_else(|| pyo3::exceptions::PyOverflowError::new_err("array is too large"))?;
            // The constructor may run arbitrary Python. Only expose an owning
            // Python bytes object, never a view over temporary Rust allocations.
            let raw = pyo3::types::PyBytes::new_with(py, bytes, |mut dest| {
                for part in columns {
                    let raw = part.numeric_bytes();
                    let (chunk, rest) = dest.split_at_mut(raw.len());
                    chunk.copy_from_slice(raw);
                    dest = rest;
                }
                Ok(())
            })?;
            let array = match array_ctor {
                Some(ctor) => ctor,
                None => {
                    let ctor = py.import("array")?.getattr("array")?;
                    array_ctor.insert(ctor)
                }
            };
            return Ok(array.call1((typecode, raw))?.into_ptr());
        }

        let raw_seq = unsafe {
            if frozen {
                ffi::PyTuple_New(len as _)
            } else {
                ffi::PyList_New(len as _)
            }
        };
        let seq = unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, raw_seq)? };
        let mut index = 0;
        for part in columns {
            match part {
                Self::Int(values) => {
                    for v in values {
                        let obj = unsafe { new_py_i64(py, v)? };
                        unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                        index += 1;
                    }
                }
                Self::Float(values) => {
                    for v in values {
                        let obj = unsafe { new_py_f64(py, v)? };
                        unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                        index += 1;
                    }
                }
                Self::Bool(values) => {
                    for b in values {
                        unsafe {
                            set_seq_item_unchecked(seq.as_ptr(), index, new_py_bool(b != 0), frozen)
                        };
                        index += 1;
                    }
                }
                Self::Str(mut strings) => {
                    if let Some(worker) = strings.worker.take() {
                        index = worker.fill(py, &seq, index, source, &strings, frozen)?;
                        continue;
                    }
                    // This owned arena contains all unescaped field bytes in the partition.
                    let ascii = strings.bytes.len() >= 4096 && strings.bytes.is_ascii();
                    for value in strings.values() {
                        let obj = match value {
                            Some(bytes) => unsafe { new_field_str(py, bytes, ascii)? },
                            None => new_py_none(py),
                        };
                        unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                        index += 1;
                    }
                }
                _ => unreachable!(),
            }
        }
        Ok(seq.into_ptr())
    }

    fn uniform_len(&self) -> usize {
        match self {
            Self::Int(v) => v.len(),
            Self::Float(v) => v.len(),
            Self::Bool(v) => v.len(),
            Self::Str(strings) => strings
                .worker
                .as_ref()
                .map_or(strings.ends.len(), |w| w.len()),
            _ => unreachable!("only uniform columns can be partitioned"),
        }
    }

    fn numeric_bytes(&self) -> &[u8] {
        let (ptr, len) = match self {
            Self::Int(v) => (v.as_ptr().cast(), std::mem::size_of_val(v.as_slice())),
            Self::Float(v) => (v.as_ptr().cast(), std::mem::size_of_val(v.as_slice())),
            _ => unreachable!(),
        };
        // i64 and f64 have no padding or uninitialized bits.
        unsafe { std::slice::from_raw_parts(ptr, len) }
    }
}

fn repeated_cardinality<'a>(
    values: impl Iterator<Item = Option<&'a [u8]>>,
    inverse_hit_rate: usize,
) -> Option<usize> {
    let mut sample = std::collections::HashSet::new();
    let mut hits = 0;
    let mut seen = 0;
    for bytes in values
        .take(512)
        .flatten()
        .filter(|b| (2..=256).contains(&b.len()))
    {
        seen += 1;
        if !sample.insert(bytes) {
            hits += 1;
        }
    }
    (hits >= 8 && hits * inverse_hit_rate >= seen).then_some(sample.len())
}

fn materialize_repeated<'a, const SLOTS: usize>(
    py: Python<'_>,
    len: usize,
    values: impl Iterator<Item = Option<&'a [u8]>>,
    frozen: bool,
) -> PyResult<*mut ffi::PyObject> {
    let raw_seq = unsafe {
        if frozen {
            ffi::PyTuple_New(len as _)
        } else {
            ffi::PyList_New(len as _)
        }
    };
    let seq = unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, raw_seq)? };
    let mut slots: [Option<(&[u8], Bound<'_, PyAny>)>; SLOTS] = std::array::from_fn(|_| None);
    let mut dictionary: std::collections::HashMap<&[u8], Bound<'_, PyAny>> =
        std::collections::HashMap::new();
    let mut decode = |bytes: &'a [u8]| -> PyResult<*mut ffi::PyObject> {
        // For a small vocabulary a direct slot usually serves the lookup.
        // A collision or a larger vocabulary uses the full equality-checked map.
        if SLOTS != 0 {
            match &mut slots[field_bucket(bytes) % SLOTS] {
                Some((key, value)) if *key == bytes => return Ok(value.clone().into_ptr()),
                slot @ None => {
                    let obj = unsafe { new_py_str(py, bytes)? };
                    *slot = Some((bytes, unsafe { Bound::from_borrowed_ptr(py, obj) }));
                    return Ok(obj);
                }
                _ => {}
            }
        }
        if let Some(value) = dictionary.get(bytes) {
            return Ok(value.clone().into_ptr());
        }
        let obj = unsafe { new_py_str(py, bytes)? };
        if dictionary.len() < 2048 - SLOTS {
            dictionary.insert(bytes, unsafe { Bound::from_borrowed_ptr(py, obj) });
        }
        Ok(obj)
    };
    for (index, value) in values.enumerate() {
        let obj = match value {
            None => new_py_none(py),
            Some(bytes) if (2..=256).contains(&bytes.len()) => decode(bytes)?,
            Some(bytes) => unsafe { new_py_str(py, bytes)? },
        };
        unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
    }
    Ok(seq.into_ptr())
}
