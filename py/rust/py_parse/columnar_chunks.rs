use std::thread;

use super::{ColStorage, ColumnarSink, HeaderMode, StringColumn, field_bucket};
use crate::core::scanner::{ScanConfig, scan_csv};
use crate::py_util::{
    new_field_str, new_py_bool, new_py_none, new_py_str, set_list_item_unchecked,
};
use pyo3::{ffi, prelude::*};

impl ColumnarSink {
    pub(super) fn scan_immutable(&mut self, data: &[u8], cfg: ScanConfig<'_>) {
        const MIN_PER_WORKER: usize = 1024 * 1024;
        let max_workers = (data.len() / MIN_PER_WORKER).min(8);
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
            let cast_auto = self.cast_auto;
            let row_width: usize = columns.iter().map(ColStorage::native_width).sum();
            let parts = thread::scope(|scope| {
                let mut handles = Vec::with_capacity(chunks.len());
                for (i, &bytes) in chunks.iter().enumerate() {
                    let last = i + 1 == chunks.len();
                    let handle = thread::Builder::new().spawn_scoped(scope, move || {
                        // LF count is only a capacity hint. Embedded or blank
                        // lines cannot cause disproportionate preallocation.
                        let rows = (memchr::memchr_iter(b'\n', bytes).count() + 1)
                            .min(bytes.len().saturating_mul(2) / row_width.max(1));
                        let mut sink = ColumnarSink::new(HeaderMode::None, cast_auto, None, None);
                        sink.has_header = true;
                        sink.cols = columns.iter().map(|c| c.empty_partition(rows)).collect();
                        let _ = scan_csv(bytes, cfg, &mut sink);
                        (last || !sink.open_quote_at_eof).then_some(sink.cols)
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
                        continue;
                    };
                    // Promotion depends on all preceding rows. Concatenation is
                    // exact only if every column retained its sampled kind.
                    if complete
                        && columns
                            .iter()
                            .zip(&part)
                            .all(|(a, b)| std::mem::discriminant(a) == std::mem::discriminant(b))
                    {
                        parts.push(part);
                    } else {
                        complete = false;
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

    fn empty_partition(&self, rows: usize) -> Self {
        match self {
            Self::Int(_) => Self::Int(Vec::with_capacity(rows)),
            Self::Float(_) => Self::Float(Vec::with_capacity(rows)),
            Self::Bool(_) => Self::Bool(Vec::with_capacity(rows)),
            Self::Str(_) => Self::Str(StringColumn {
                bytes: Vec::new(),
                ends: Vec::with_capacity(rows),
            }),
            _ => unreachable!("only uniform columns can be partitioned"),
        }
    }

    pub(super) fn finish_uniform(
        self,
        py: Python<'_>,
        parts: &mut [std::vec::IntoIter<Self>],
    ) -> PyResult<*mut ffi::PyObject> {
        let len = self.uniform_len()
            + parts
                .iter()
                .map(|p| p.as_slice()[0].uniform_len())
                .sum::<usize>();
        let typecode = match &self {
            Self::Int(_) => Some("q"),
            Self::Float(_) => Some("d"),
            _ => None,
        };
        let distinct = if matches!(&self, Self::Str(_)) && len >= 2048 {
            repeated_cardinality(
                std::iter::once(&self)
                    .chain(parts.iter().map(|p| &p.as_slice()[0]))
                    .flat_map(|col| col.strings().values()),
            )
        } else {
            None
        };
        let columns = std::iter::once(self).chain(parts.iter_mut().map(|p| p.next().unwrap()));
        if let Some(distinct) = distinct {
            // Keep the arenas alive while the dictionary borrows its keys.
            let parts: Vec<_> = columns.collect();
            let values = parts.iter().flat_map(|col| col.strings().values());
            return if distinct <= 16 {
                materialize_repeated::<64>(py, len, values)
            } else {
                materialize_repeated::<0>(py, len, values)
            };
        }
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
            let array = py.import("array")?.getattr("array")?;
            return Ok(array.call1((typecode, raw))?.into_ptr());
        }

        let list = unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, ffi::PyList_New(len as _))? };
        let mut index = 0;
        for part in columns {
            match part {
                Self::Bool(values) => {
                    for b in values {
                        unsafe {
                            set_list_item_unchecked(list.as_ptr(), index, new_py_bool(b != 0))
                        };
                        index += 1;
                    }
                }
                Self::Str(strings) => {
                    // This owned arena contains all unescaped field bytes in the partition.
                    let ascii = strings.bytes.len() >= 4096 && strings.bytes.is_ascii();
                    for value in strings.values() {
                        let obj = match value {
                            Some(bytes) => unsafe { new_field_str(py, bytes, ascii)? },
                            None => new_py_none(py),
                        };
                        unsafe { set_list_item_unchecked(list.as_ptr(), index, obj) };
                        index += 1;
                    }
                }
                _ => unreachable!(),
            }
        }
        Ok(list.into_ptr())
    }

    fn strings(&self) -> &StringColumn {
        match self {
            Self::Str(strings) => strings,
            _ => unreachable!("only string columns can share decoded values"),
        }
    }

    fn uniform_len(&self) -> usize {
        match self {
            Self::Int(v) => v.len(),
            Self::Float(v) => v.len(),
            Self::Bool(v) => v.len(),
            Self::Str(strings) => strings.ends.len(),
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

fn repeated_cardinality<'a>(values: impl Iterator<Item = Option<&'a [u8]>>) -> Option<usize> {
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
    (hits >= 8 && hits * 8 >= seen).then_some(sample.len())
}

fn materialize_repeated<'a, const SLOTS: usize>(
    py: Python<'_>,
    len: usize,
    values: impl Iterator<Item = Option<&'a [u8]>>,
) -> PyResult<*mut ffi::PyObject> {
    let list = unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, ffi::PyList_New(len as _))? };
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
        unsafe { set_list_item_unchecked(list.as_ptr(), index, obj) };
    }
    Ok(list.into_ptr())
}
