use std::sync::Arc;

use super::worker_strings::{SourcePartition, WorkerStrings};

use super::{ColStorage, ColumnarSink, HeaderMode, StringColumn, field_bucket, prescan_block_16b};
use crate::core::cast::{AutoCast, autocast_unquoted};
use crate::core::scanner::{Control, RowSink, ScanConfig, scan_csv, scan_csv_with_flags};
use crate::py_parse::{new_py_bool, new_py_f64, new_py_i64, new_py_none, set_seq_item_unchecked};
use crate::py_util::{new_field_str, new_py_str};
use pyo3::{ffi, prelude::*};

impl ColumnarSink {
    pub(super) fn scan_immutable(&mut self, data: &[u8], cfg: ScanConfig<'_>) {
        const MIN_PER_WORKER: usize = 1024 * 1024;
        let max_workers = data.len() / MIN_PER_WORKER;
        if max_workers >= 2
            && self.has_header
            && self.requested_columns.is_none()
            && self.limit.is_none()
            && cfg.standard_newline
            && cfg.delim.len() == 1
            && !matches!(cfg.delim[0], b'"' | b'\n' | b'\r')
        {
            let workers = crate::core::worker_budget(usize::MAX, max_workers);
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
            let mut results: Vec<Option<Vec<ColStorage>>> =
                (0..chunks.len()).map(|_| None).collect();
            let data_addr = data.as_ptr() as usize;
            let last_idx = chunks.len() - 1;
            crate::core::pool::run_mut_slice(&mut results, |i, slot| {
                let bytes = chunks[i];
                let last = i == last_idx;
                // LF count is only a capacity hint. Embedded or blank
                // lines cannot cause disproportionate preallocation.
                let rows = (memchr::memchr_iter(b'\n', bytes).count() + 1)
                    .min(bytes.len().saturating_mul(2) / row_width.max(1));
                let mut bits = Vec::new();
                let flags = prescan_block_16b(bytes, &mut bits);
                let ascii = uses_source && flags.is_ascii;
                let non_ascii_blocks = if uses_source && !flags.is_ascii {
                    Some(Arc::<[u64]>::from(bits))
                } else {
                    None
                };
                let partition = SourcePartition {
                    // Addresses only classify scanner fields. Materialization
                    // indexes the original, live source slice by offset.
                    address: bytes.as_ptr() as usize,
                    offset: bytes.as_ptr() as usize - data_addr,
                    length: bytes.len(),
                    ascii,
                    non_ascii_blocks,
                };
                let cols = columns
                    .iter()
                    .zip(repeated)
                    .map(|(c, &distinct)| c.empty_partition(rows, distinct, &partition))
                    .collect();
                let mut sink = UniformPartition {
                    cols,
                    open_quote: false,
                };
                if scan_csv_with_flags(bytes, cfg, flags.has_quote, flags.has_cr, &mut sink).is_ok()
                    && (last || !sink.open_quote)
                {
                    *slot = Some(sink.cols);
                }
            });
            if results.iter().all(Option::is_some) {
                self.parts = results.into_iter().map(Option::unwrap).collect();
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

    #[inline(always)]
    fn cell(&mut self, col: usize, bytes: &[u8], quoted: bool) -> Result<(), ()> {
        match &mut self.cols[col] {
            ColStorage::Str(strings) => {
                strings.push(bytes);
                Ok(())
            }
            ColStorage::Int(values) => {
                if quoted {
                    return Err(());
                }
                let n = parse_i64_fast(bytes).ok_or(())?;
                values.push(n);
                Ok(())
            }
            ColStorage::Float(values) => {
                if quoted {
                    return Err(());
                }
                let f = parse_f64_fast(bytes).ok_or(())?;
                values.push(f);
                Ok(())
            }
            ColStorage::Bool(values) => {
                if quoted {
                    return Err(());
                }
                let b = if bytes == b"true" {
                    1u8
                } else if bytes == b"false" {
                    0u8
                } else {
                    return Err(());
                };
                values.push(b);
                Ok(())
            }
            _ => unreachable!("only uniform columns can be partitioned"),
        }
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

const POW10: [f64; 16] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15,
];

#[inline(always)]
fn parse_i64_fast(bytes: &[u8]) -> Option<i64> {
    let &first = bytes.first()?;
    let negative = first == b'-';
    let digits = if negative || first == b'+' {
        &bytes[1..]
    } else {
        bytes
    };
    if digits.is_empty() {
        return None;
    }
    if digits.len() <= 18 {
        let mut value = 0i64;
        for &b in digits {
            let d = b.wrapping_sub(b'0');
            if d > 9 {
                return None;
            }
            value = value * 10 + i64::from(d);
        }
        return Some(if negative { -value } else { value });
    }
    match autocast_unquoted(bytes) {
        AutoCast::Int(n) => Some(n),
        _ => None,
    }
}

#[inline(always)]
fn parse_f64_fast(bytes: &[u8]) -> Option<f64> {
    let &first = bytes.first()?;
    let negative = first == b'-';
    let digits = if negative || first == b'+' {
        &bytes[1..]
    } else {
        bytes
    };
    if digits.is_empty() {
        return None;
    }
    if digits.len() <= 16 {
        let mut n = 0usize;
        let mut value = 0i64;
        while n < digits.len() {
            let d = digits[n].wrapping_sub(b'0');
            if d > 9 {
                break;
            }
            value = value * 10 + i64::from(d);
            n += 1;
        }
        if n == digits.len() {
            if n <= 15 {
                let f = value as f64;
                return Some(if negative && value != 0 { -f } else { f });
            }
            return match autocast_unquoted(bytes) {
                AutoCast::Int(v) if v.unsigned_abs() <= super::MAX_SAFE_INTEGER => Some(v as f64),
                _ => None,
            };
        }
        if digits[n] == b'.' {
            if digits.len() == 1 {
                return None;
            }
            let fraction = &digits[n + 1..];
            let mut mantissa = value;
            for &b in fraction {
                let d = b.wrapping_sub(b'0');
                if d > 9 {
                    if matches!(b, b'e' | b'E') {
                        return match autocast_unquoted(bytes) {
                            AutoCast::Float(f) => Some(f),
                            _ => None,
                        };
                    }
                    return None;
                }
                mantissa = mantissa * 10 + i64::from(d);
            }
            let f = mantissa as f64 / POW10[fraction.len()];
            return Some(if negative && mantissa != 0 { -f } else { f });
        }
        if matches!(digits[n], b'e' | b'E') {
            return match autocast_unquoted(bytes) {
                AutoCast::Float(f) => Some(f),
                _ => None,
            };
        }
        return None;
    }
    match autocast_unquoted(bytes) {
        AutoCast::Float(f) => Some(f),
        AutoCast::Int(v) if v.unsigned_abs() <= super::MAX_SAFE_INTEGER => Some(v as f64),
        _ => None,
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
        partition: &SourcePartition,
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
            let array = match array_ctor {
                Some(ctor) => ctor,
                None => {
                    let ctor = py.import("array")?.getattr("array")?;
                    array_ctor.insert(ctor)
                }
            };
            if len == 0 {
                return Ok(array.call1((typecode,))?.into_ptr());
            }
            // Allocate the final array.array directly and copy each partition's
            // slice into its writable buffer, avoiding a full-size PyBytes copy.
            let seed = array.call1((typecode, &b"\0\0\0\0\0\0\0\0"[..]))?;
            let arr = unsafe {
                Bound::<PyAny>::from_owned_ptr_or_err(
                    py,
                    ffi::PySequence_Repeat(seed.as_ptr(), len as ffi::Py_ssize_t),
                )?
            };
            let mut view = std::mem::MaybeUninit::<ffi::Py_buffer>::zeroed();
            let got_buf = unsafe {
                ffi::PyObject_GetBuffer(arr.as_ptr(), view.as_mut_ptr(), ffi::PyBUF_WRITABLE) == 0
            };
            if got_buf {
                let mut view = unsafe { view.assume_init() };
                let valid = view.len == bytes as isize
                    && !view.buf.is_null()
                    && view.readonly == 0
                    && unsafe { ffi::PyBuffer_IsContiguous(&view, b'C' as _) != 0 };
                if valid {
                    let mut offset = 0usize;
                    let dst = view.buf.cast::<u8>();
                    for part in columns {
                        let raw = part.numeric_bytes();
                        debug_assert!(offset + raw.len() <= bytes);
                        unsafe {
                            std::ptr::copy_nonoverlapping(raw.as_ptr(), dst.add(offset), raw.len());
                        }
                        offset += raw.len();
                    }
                    unsafe { ffi::PyBuffer_Release(&mut view) };
                    return Ok(arr.into_ptr());
                }
                unsafe { ffi::PyBuffer_Release(&mut view) };
            } else {
                unsafe { ffi::PyErr_Clear() };
            }
            // Fallback if `array.array` was monkeypatched with a non-buffer type.
            let raw = pyo3::types::PyBytes::new_with(py, bytes, |mut dest| {
                for part in columns {
                    let raw = part.numeric_bytes();
                    let (chunk, rest) = dest.split_at_mut(raw.len());
                    chunk.copy_from_slice(raw);
                    dest = rest;
                }
                Ok(())
            })?;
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
