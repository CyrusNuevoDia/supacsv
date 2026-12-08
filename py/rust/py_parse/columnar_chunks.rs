use std::sync::Arc;

use super::worker_strings::{PredecodedUtf8, ShortAsciiCache, SourcePartition, WorkerStrings};

use super::{
    ColStorage, ColVal, ColumnarSink, HeaderMode, MAX_SAFE_INTEGER, StringColumn, field_bucket,
    prescan_block_16b,
};
use crate::core::cast::{AutoCast, autocast_unquoted};
use crate::core::scanner::{Control, RowSink, ScanConfig, scan_csv, scan_csv_with_flags};
use crate::py_parse::{
    new_py_bigint, new_py_bool, new_py_f64, new_py_i64, new_py_none, set_seq_item_unchecked,
};
use crate::py_util::{new_compact_ascii_str, new_field_str, new_py_str};
use pyo3::{ffi, prelude::*};

impl ColumnarSink {
    pub(super) fn scan_immutable(&mut self, data: &[u8], cfg: ScanConfig<'_>) {
        const MIN_PER_WORKER: usize = 512 * 1024;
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
        let Some(sample_end) = next_unquoted_line_end(data, sample) else {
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
        let chunks = quote_aware_chunks(tail, workers);
        if chunks.len() > 1 {
            let columns = &self.cols;
            let cast_auto = self.cast_auto;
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
            let prefix_rows = columns.first().map_or(1, ColStorage::part_len).max(1);
            let sample_denom = sample_end.max(1);
            crate::core::pool::run_mut_slice(&mut results, |i, slot| {
                let bytes = chunks[i];
                let last = i == last_idx;
                let rows = ((bytes.len() as u128 * prefix_rows as u128 / sample_denom as u128)
                    as usize
                    + 64)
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
                let mut sink = ColumnarPartition {
                    cols,
                    cast_auto,
                    open_quote: false,
                };
                if scan_csv_with_flags(bytes, cfg, flags.has_quote, flags.has_cr, &mut sink).is_ok()
                    && (last || !sink.open_quote)
                {
                    // Pre-decode non-ASCII UTF-8 string partitions in parallel outside the GIL
                    // so GIL materialization only calls `PyUnicode_New` + `memcpy`.
                    if !flags.is_ascii {
                        for col in &mut sink.cols {
                            if let ColStorage::Str(strings) = col {
                                match strings.worker.take() {
                                    Some(worker) => match *worker {
                                        WorkerStrings::Source(sf) => {
                                            let pre =
                                                PredecodedUtf8::from_source(sf, bytes, strings);
                                            strings.bytes = Vec::new();
                                            strings.ends = Vec::new();
                                            strings.worker =
                                                Some(Box::new(WorkerStrings::Predecoded(pre)));
                                        }
                                        WorkerStrings::Small(enc)
                                            if enc.bailed_out() || !strings.bytes.is_ascii() =>
                                        {
                                            let pre = PredecodedUtf8::from_encoder(enc, strings);
                                            strings.bytes = Vec::new();
                                            strings.ends = Vec::new();
                                            strings.worker =
                                                Some(Box::new(WorkerStrings::Predecoded(pre)));
                                        }
                                        WorkerStrings::Repeated(enc)
                                            if enc.bailed_out() || !strings.bytes.is_ascii() =>
                                        {
                                            let pre = PredecodedUtf8::from_encoder(enc, strings);
                                            strings.bytes = Vec::new();
                                            strings.ends = Vec::new();
                                            strings.worker =
                                                Some(Box::new(WorkerStrings::Predecoded(pre)));
                                        }
                                        other => {
                                            strings.worker = Some(Box::new(other));
                                        }
                                    },
                                    None if !strings.known_ascii && !strings.bytes.is_ascii() => {
                                        let pre = PredecodedUtf8::from_string_column(strings);
                                        strings.bytes = Vec::new();
                                        strings.ends = Vec::new();
                                        strings.worker =
                                            Some(Box::new(WorkerStrings::Predecoded(pre)));
                                    }
                                    None => {}
                                }
                            }
                        }
                    }
                    *slot = Some(sink.cols);
                }
            });
            if results.iter().all(Option::is_some) {
                let mut parts: Vec<Vec<ColStorage>> =
                    results.into_iter().map(Option::unwrap).collect();
                // If any column promoted to Str in chunk `j`, any chunk `k > j`
                // that stayed numeric/bool could have normalized spellings (e.g. "1.50" -> "1.5").
                // Re-scan only those trailing chunks with the affected columns forced to Str
                // so parallel output stays 100% byte-for-byte identical to serial parsing.
                if cast_auto && parts.len() > 1 {
                    let ncols = self.cols.len();
                    let mut first_str_chunk = vec![usize::MAX; ncols];
                    for (c, col) in self.cols.iter().enumerate() {
                        if matches!(col, ColStorage::Str(_)) {
                            first_str_chunk[c] = 0;
                        }
                    }
                    let mut need_rescan_from = usize::MAX;
                    let mut force_str = vec![false; ncols];
                    for (pi, pcols) in parts.iter().enumerate() {
                        for (c, col) in pcols.iter().enumerate() {
                            if col.forces_str_in_later_chunks(&self.cols[c])
                                && first_str_chunk[c] == usize::MAX
                            {
                                first_str_chunk[c] = pi;
                            } else if first_str_chunk[c] < pi
                                && !matches!(
                                    col,
                                    ColStorage::Str(_) | ColStorage::Unset | ColStorage::AllNone(_)
                                )
                            {
                                force_str[c] = true;
                                need_rescan_from = need_rescan_from.min(pi);
                            }
                        }
                    }
                    if need_rescan_from < parts.len() {
                        let tail_parts = &mut parts[need_rescan_from..];
                        let tail_chunks = &chunks[need_rescan_from..];
                        let force_str = force_str.as_slice();
                        let max_keep = force_str.iter().rposition(|&f| f);
                        crate::core::pool::run_mut_slice(tail_parts, |rel_i, part_cols| {
                            let bytes = tail_chunks[rel_i];
                            let rows = (memchr::memchr_iter(b'\n', bytes).count() + 1)
                                .min(bytes.len().saturating_mul(2) / row_width.max(1));
                            let mut bits = Vec::new();
                            let flags = prescan_block_16b(bytes, &mut bits);
                            let ascii = flags.is_ascii;
                            let non_ascii_blocks =
                                (!flags.is_ascii).then(|| Arc::<[u64]>::from(bits));
                            let partition = SourcePartition {
                                address: bytes.as_ptr() as usize,
                                offset: bytes.as_ptr() as usize - data_addr,
                                length: bytes.len(),
                                ascii,
                                non_ascii_blocks,
                            };
                            let mut rescan_cols: Vec<Option<StringColumn>> = force_str
                                .iter()
                                .map(|&f| {
                                    f.then(|| StringColumn {
                                        worker: Some(Box::new(WorkerStrings::new(
                                            rows, None, &partition,
                                        ))),
                                        bytes: Vec::new(),
                                        ends: Vec::new(),
                                        known_ascii: false,
                                    })
                                })
                                .collect();
                            let mut sink = RescanPartition {
                                cols: &mut rescan_cols,
                                max_keep,
                            };
                            let _ = scan_csv_with_flags(
                                bytes,
                                cfg,
                                flags.has_quote,
                                flags.has_cr,
                                &mut sink,
                            );
                            for (c, col_opt) in rescan_cols.into_iter().enumerate() {
                                if let Some(mut strings) = col_opt {
                                    if !flags.is_ascii
                                        && let Some(worker) = strings.worker.take()
                                    {
                                        match *worker {
                                            WorkerStrings::Source(sf) => {
                                                let pre = PredecodedUtf8::from_source(
                                                    sf, bytes, &strings,
                                                );
                                                strings.bytes = Vec::new();
                                                strings.ends = Vec::new();
                                                strings.worker =
                                                    Some(Box::new(WorkerStrings::Predecoded(pre)));
                                            }
                                            other => {
                                                strings.worker = Some(Box::new(other));
                                            }
                                        }
                                    }
                                    part_cols[c] = ColStorage::Str(strings);
                                }
                            }
                        });
                    }

                    // Pre-format any Int/Float/Mixed partitions of columns that will be
                    // promoted to Str in parallel outside the GIL so `finish_promoted_str`
                    // never formats numbers serially under the GIL.
                    let mut col_promoted_str = vec![false; ncols];
                    for (c, promoted) in col_promoted_str.iter_mut().enumerate() {
                        let mut has_str = matches!(self.cols[c], ColStorage::Str(_));
                        let mut has_num = matches!(
                            self.cols[c],
                            ColStorage::Int(_)
                                | ColStorage::Float(_)
                                | ColStorage::Mixed { has_num: true, .. }
                        );
                        let mut has_bool = matches!(
                            self.cols[c],
                            ColStorage::Bool(_) | ColStorage::Mixed { has_bool: true, .. }
                        );
                        for pcols in &parts {
                            match &pcols[c] {
                                ColStorage::Str(_) => has_str = true,
                                ColStorage::Int(_) | ColStorage::Float(_) => has_num = true,
                                ColStorage::Bool(_) => has_bool = true,
                                ColStorage::Mixed {
                                    has_num: mn,
                                    has_bool: mb,
                                    has_str_or_bool,
                                    ..
                                } => {
                                    if *mn {
                                        has_num = true;
                                    }
                                    if *mb {
                                        has_bool = true;
                                    }
                                    if *has_str_or_bool && !*mb {
                                        has_str = true;
                                    }
                                }
                                _ => {}
                            }
                        }
                        *promoted = has_str || (has_num && has_bool);
                    }
                    if col_promoted_str.iter().any(|&p| p) {
                        for (c, &promoted) in col_promoted_str.iter().enumerate() {
                            if promoted
                                && matches!(
                                    self.cols[c],
                                    ColStorage::Int(_)
                                        | ColStorage::Float(_)
                                        | ColStorage::Mixed { .. }
                                )
                            {
                                self.cols[c].promote_to_str();
                            }
                        }
                        let promoted_slice = col_promoted_str.as_slice();
                        crate::core::pool::run_mut_slice(&mut parts, |_pi, pcols| {
                            for (c, &promoted) in promoted_slice.iter().enumerate() {
                                if promoted
                                    && matches!(
                                        pcols[c],
                                        ColStorage::Int(_)
                                            | ColStorage::Float(_)
                                            | ColStorage::Mixed { .. }
                                    )
                                {
                                    pcols[c].promote_to_str();
                                }
                            }
                        });
                    }
                }
                self.parts = parts;
                return true;
            }
        }
        let _ = scan_csv(tail, cfg, self);
        true
    }
}

// Minimal sink for targeted trailing-chunk rescans after late type promotion:
// only retains columns flagged in `cols`, skipping all already-finalized columns.
struct RescanPartition<'a> {
    cols: &'a mut [Option<StringColumn>],
    max_keep: Option<usize>,
}

impl RowSink for RescanPartition<'_> {
    type Error = ();
    fn need_header(&self) -> bool {
        false
    }
    fn keep_col(&self, col: usize) -> bool {
        self.cols.get(col).is_some_and(Option::is_some)
    }
    fn max_keep_col(&self) -> Option<usize> {
        self.max_keep
    }
    fn begin_row(&mut self) -> Result<(), ()> {
        Ok(())
    }
    #[inline(always)]
    fn cell(&mut self, col: usize, bytes: &[u8], _quoted: bool) -> Result<(), ()> {
        if let Some(strings) = &mut self.cols[col] {
            strings.push(bytes);
        }
        Ok(())
    }
    fn end_row(&mut self, width: usize) -> Result<Control, ()> {
        for col in self.cols.iter_mut().skip(width).flatten() {
            col.push_none();
        }
        Ok(Control::Continue)
    }
}

// Each partition starts with the types observed in the prefix and promotes its
// own columns locally in parallel; types are unified across partitions at join time.
struct ColumnarPartition {
    cols: Vec<ColStorage>,
    cast_auto: bool,
    open_quote: bool,
}

impl RowSink for ColumnarPartition {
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
        if !self.cast_auto {
            self.cols[col].push_raw_str(bytes);
            return Ok(());
        }
        match &mut self.cols[col] {
            ColStorage::Str(strings) => {
                strings.push(bytes);
                return Ok(());
            }
            ColStorage::Int(values) => {
                if !quoted && let Some(n) = parse_i64_fast(bytes) {
                    values.push(n);
                    return Ok(());
                }
            }
            ColStorage::Float(values) => {
                if !quoted && let Some(f) = parse_f64_fast(bytes) {
                    values.push(f);
                    return Ok(());
                }
            }
            ColStorage::Bool(values) if !quoted => {
                if bytes == b"true" {
                    values.push(1);
                    return Ok(());
                } else if bytes == b"false" {
                    values.push(0);
                    return Ok(());
                }
            }
            _ => {}
        }
        self.cols[col].push_auto(bytes, quoted);
        Ok(())
    }

    fn end_row(&mut self, width: usize) -> Result<Control, ()> {
        for col in self.cols.iter_mut().skip(width) {
            col.push_none();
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

fn advance_to_unquoted_line_end(data: &[u8], mut pos: usize, mut in_quote: bool) -> Option<usize> {
    let len = data.len();
    while pos < len {
        if in_quote {
            let rel = memchr::memchr(b'"', &data[pos..])?;
            pos += rel + 1;
            in_quote = false;
        } else {
            let rel = memchr::memchr3(b'"', b'\n', b'\r', &data[pos..])?;
            let hit = pos + rel;
            let b = data[hit];
            if b == b'"' {
                pos = hit + 1;
                in_quote = true;
            } else {
                let end = hit + 1 + usize::from(b == b'\r' && data.get(hit + 1) == Some(&b'\n'));
                return (end < len).then_some(end);
            }
        }
    }
    None
}

pub(super) fn next_unquoted_line_end(data: &[u8], from: usize) -> Option<usize> {
    if from >= data.len() {
        return None;
    }
    let in_quote = crate::core::scanner::quote_parity_odd(&data[..from]);
    advance_to_unquoted_line_end(data, from, in_quote)
}

pub(super) fn quote_aware_chunks(data: &[u8], workers: usize) -> Vec<&[u8]> {
    if workers <= 1 || data.is_empty() {
        return vec![data];
    }
    let size = data.len().div_ceil(workers);
    let mut targets = Vec::with_capacity(workers - 1);
    for i in 1..workers {
        let t = size * i;
        if t < data.len() {
            targets.push(t);
        }
    }
    if targets.is_empty() {
        return vec![data];
    }
    // Count quote parity in parallel across the slices preceding each target cut.
    let mut parities = vec![0u8; targets.len()];
    let mut prev = 0usize;
    let slices: Vec<&[u8]> = targets
        .iter()
        .map(|&t| {
            let s = &data[prev..t];
            prev = t;
            s
        })
        .collect();
    crate::core::pool::run_mut_slice(&mut parities, |i, slot| {
        *slot = u8::from(crate::core::scanner::quote_parity_odd(slices[i]));
    });

    let mut chunks = Vec::with_capacity(workers);
    let mut start = 0usize;
    let mut in_quote = false;
    for (&target, &p) in targets.iter().zip(&parities) {
        in_quote ^= p != 0;
        if target > start
            && let Some(end) = advance_to_unquoted_line_end(data, target, in_quote)
        {
            chunks.push(&data[start..end]);
            start = end;
        }
    }
    chunks.push(&data[start..]);
    chunks
}

impl ColStorage {
    fn forces_str_in_later_chunks(&self, prefix: &Self) -> bool {
        if matches!(self, Self::Str(_)) {
            return true;
        }
        let prefix_is_num = matches!(
            prefix,
            Self::Int(_) | Self::Float(_) | Self::Mixed { has_num: true, .. }
        );
        let prefix_is_bool = matches!(prefix, Self::Bool(_) | Self::Mixed { has_bool: true, .. });
        let self_is_num = matches!(
            self,
            Self::Int(_) | Self::Float(_) | Self::Mixed { has_num: true, .. }
        );
        let self_is_bool = matches!(self, Self::Bool(_) | Self::Mixed { has_bool: true, .. });
        (prefix_is_num && self_is_bool) || (prefix_is_bool && self_is_num)
    }

    fn native_width(&self) -> usize {
        match self {
            Self::Int(_) | Self::Float(_) => 8,
            Self::Bool(_) => 1,
            Self::Str(_) | Self::Mixed { .. } => std::mem::size_of::<usize>(),
            Self::Unset | Self::AllNone(_) => 1,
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
                known_ascii: false,
            }),
            Self::Unset | Self::AllNone(_) | Self::Mixed { .. } => Self::Unset,
        }
    }

    fn part_len(&self) -> usize {
        match self {
            Self::Unset => 0,
            Self::AllNone(n) => *n,
            Self::Int(v) => v.len(),
            Self::Float(v) => v.len(),
            Self::Bool(v) => v.len(),
            Self::Str(strings) => strings
                .worker
                .as_ref()
                .map_or(strings.ends.len(), |w| w.len()),
            Self::Mixed { items, .. } => items.len(),
        }
    }

    pub(super) fn finish_parts<'py>(
        self,
        py: Python<'py>,
        parts: &mut [std::vec::IntoIter<Self>],
        source: &[u8],
        packed: bool,
        frozen: bool,
        array_ctor: &mut Option<Bound<'py, PyAny>>,
    ) -> PyResult<*mut ffi::PyObject> {
        let mut all_parts = Vec::with_capacity(parts.len() + 1);
        all_parts.push(self);
        for p in parts.iter_mut() {
            all_parts.push(p.next().unwrap());
        }

        let total_len: usize = all_parts.iter().map(Self::part_len).sum();
        if total_len == 0 {
            let seq = unsafe {
                if frozen {
                    ffi::PyTuple_New(0)
                } else {
                    ffi::PyList_New(0)
                }
            };
            if seq.is_null() {
                return Err(PyErr::fetch(py));
            }
            return Ok(seq);
        }

        let mut has_int = false;
        let mut has_float = false;
        let mut has_bool = false;
        let mut has_str = false;
        let mut has_none = false;
        let mut has_mixed = false;
        let mut all_ints_safe = true;

        for part in &all_parts {
            match part {
                Self::Unset => {}
                Self::AllNone(0) => {}
                Self::AllNone(_) => has_none = true,
                Self::Int(v) => {
                    if !v.is_empty() {
                        has_int = true;
                    }
                }
                Self::Float(v) => {
                    if !v.is_empty() {
                        has_float = true;
                    }
                }
                Self::Bool(v) => {
                    if !v.is_empty() {
                        has_bool = true;
                    }
                }
                Self::Str(s) => {
                    if s.worker.as_ref().map_or(s.ends.len(), |w| w.len()) > 0 {
                        has_str = true;
                    }
                }
                Self::Mixed {
                    items,
                    has_str_or_bool,
                    has_num,
                    has_bool: mb,
                } => {
                    if !items.is_empty() {
                        has_mixed = true;
                        if *has_num {
                            has_int = true;
                        }
                        if *mb {
                            has_bool = true;
                        }
                        if *has_str_or_bool && !*mb {
                            has_str = true;
                        }
                    }
                }
            }
        }

        // Fast path 1: all non-empty parts are uniform Int, Float, Bool, or Str.
        let is_uniform_int =
            has_int && !has_float && !has_bool && !has_str && !has_none && !has_mixed;
        let is_uniform_float =
            has_float && !has_int && !has_bool && !has_str && !has_none && !has_mixed;
        let is_uniform_bool =
            has_bool && !has_int && !has_float && !has_str && !has_none && !has_mixed;
        let is_uniform_str =
            has_str && !has_int && !has_float && !has_bool && !has_none && !has_mixed;

        if is_uniform_int || is_uniform_float || is_uniform_bool || is_uniform_str {
            return finish_uniform_vec(
                py, all_parts, total_len, source, packed, frozen, array_ctor,
            );
        }

        // Fast path 2: Int + Float -> unified Float (if all i64 fit in MAX_SAFE_INTEGER).
        if has_int && has_float && !has_bool && !has_str && !has_none && !has_mixed {
            for part in &all_parts {
                if let Self::Int(v) = part
                    && !v.iter().all(|&x| x.unsigned_abs() <= MAX_SAFE_INTEGER)
                {
                    all_ints_safe = false;
                    break;
                }
            }
            if all_ints_safe {
                return finish_promoted_float(py, all_parts, total_len, packed, frozen, array_ctor);
            }
        }

        // Rule 3: Str or num+bool collision -> unified Str (preserving None).
        if has_str || ((has_int || has_float) && has_bool) {
            return finish_promoted_str(py, all_parts, total_len, source, frozen);
        }

        // Rule 4: Mixed (e.g. Int/Float + None/BigInt/unsafe Int, or Bool + None).
        finish_mixed_parts(py, all_parts, total_len, frozen)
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
                        index = worker.fill(py, &seq, index, source, &strings, frozen, None)?;
                        continue;
                    }
                    // This owned arena contains all unescaped field bytes in the partition.
                    let ascii = strings.bytes.is_ascii();
                    for value in strings.values() {
                        let obj = match value {
                            Some(bytes) if ascii => unsafe { new_compact_ascii_str(py, bytes)? },
                            Some(bytes) => unsafe { new_field_str(py, bytes, false)? },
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

fn new_seq<'py>(py: Python<'py>, len: usize, frozen: bool) -> PyResult<Bound<'py, PyAny>> {
    let raw_seq = unsafe {
        if frozen {
            ffi::PyTuple_New(len as ffi::Py_ssize_t)
        } else {
            ffi::PyList_New(len as ffi::Py_ssize_t)
        }
    };
    unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, raw_seq) }
}

fn finish_uniform_vec<'py>(
    py: Python<'py>,
    all_parts: Vec<ColStorage>,
    len: usize,
    source: &[u8],
    packed: bool,
    frozen: bool,
    array_ctor: &mut Option<Bound<'py, PyAny>>,
) -> PyResult<*mut ffi::PyObject> {
    let first_non_empty = all_parts
        .iter()
        .find(|p| p.part_len() > 0)
        .expect("len > 0");
    let typecode = if packed {
        match first_non_empty {
            ColStorage::Int(_) => Some("q"),
            ColStorage::Float(_) => Some("d"),
            _ => None,
        }
    } else {
        None
    };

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
                for part in all_parts {
                    if part.part_len() == 0 {
                        continue;
                    }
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
        let raw = pyo3::types::PyBytes::new_with(py, bytes, |mut dest| {
            for part in all_parts {
                if part.part_len() == 0 {
                    continue;
                }
                let raw = part.numeric_bytes();
                let (chunk, rest) = dest.split_at_mut(raw.len());
                chunk.copy_from_slice(raw);
                dest = rest;
            }
            Ok(())
        })?;
        return Ok(array.call1((typecode, raw))?.into_ptr());
    }

    let mut short_cache = if matches!(first_non_empty, ColStorage::Str(_)) {
        detect_short_ascii_cache(&all_parts, len, source)
    } else {
        None
    };

    let seq = new_seq(py, len, frozen)?;
    let mut index = 0;
    for part in all_parts {
        match part {
            ColStorage::Unset => {}
            ColStorage::Int(values) => {
                for v in values {
                    let obj = unsafe { new_py_i64(py, v)? };
                    unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                    index += 1;
                }
            }
            ColStorage::Float(values) => {
                for v in values {
                    let obj = unsafe { new_py_f64(py, v)? };
                    unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                    index += 1;
                }
            }
            ColStorage::Bool(values) => {
                let seq_ptr = seq.as_ptr();
                if frozen {
                    for b in values {
                        unsafe {
                            ffi::PyTuple_SET_ITEM(
                                seq_ptr,
                                index as ffi::Py_ssize_t,
                                new_py_bool(b != 0),
                            );
                        }
                        index += 1;
                    }
                } else {
                    for b in values {
                        unsafe {
                            ffi::PyList_SET_ITEM(
                                seq_ptr,
                                index as ffi::Py_ssize_t,
                                new_py_bool(b != 0),
                            );
                        }
                        index += 1;
                    }
                }
            }
            ColStorage::Str(mut strings) => {
                if let Some(worker) = strings.worker.take() {
                    index = worker.fill(
                        py,
                        &seq,
                        index,
                        source,
                        &strings,
                        frozen,
                        short_cache.as_mut(),
                    )?;
                    continue;
                }
                let ascii = strings.bytes.is_ascii();
                if ascii && let Some(ref mut cache) = short_cache {
                    for value in strings.values() {
                        let obj = match value {
                            Some(bytes) => cache.get_or_insert(py, bytes)?,
                            None => new_py_none(py),
                        };
                        unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                        index += 1;
                    }
                } else {
                    for value in strings.values() {
                        let obj = match value {
                            Some(bytes) if ascii => unsafe { new_compact_ascii_str(py, bytes)? },
                            Some(bytes) => unsafe { new_field_str(py, bytes, false)? },
                            None => new_py_none(py),
                        };
                        unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                        index += 1;
                    }
                }
            }
            _ => unreachable!(),
        }
    }
    Ok(seq.into_ptr())
}

fn finish_promoted_float<'py>(
    py: Python<'py>,
    all_parts: Vec<ColStorage>,
    len: usize,
    packed: bool,
    frozen: bool,
    array_ctor: &mut Option<Bound<'py, PyAny>>,
) -> PyResult<*mut ffi::PyObject> {
    if packed {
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
        let seed = array.call1(("d", &b"\0\0\0\0\0\0\0\0"[..]))?;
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
                let dst = view.buf.cast::<f64>();
                let mut offset = 0usize;
                for part in all_parts {
                    match part {
                        ColStorage::Unset => {}
                        ColStorage::Float(v) => {
                            unsafe {
                                std::ptr::copy_nonoverlapping(v.as_ptr(), dst.add(offset), v.len());
                            }
                            offset += v.len();
                        }
                        ColStorage::Int(v) => {
                            for x in v {
                                unsafe { dst.add(offset).write(x as f64) };
                                offset += 1;
                            }
                        }
                        _ => unreachable!(),
                    }
                }
                unsafe { ffi::PyBuffer_Release(&mut view) };
                return Ok(arr.into_ptr());
            }
            unsafe { ffi::PyBuffer_Release(&mut view) };
        } else {
            unsafe { ffi::PyErr_Clear() };
        }
        let raw = pyo3::types::PyBytes::new_with(py, bytes, |mut dest| {
            for part in all_parts {
                match part {
                    ColStorage::Unset => {}
                    ColStorage::Float(v) => {
                        let src = unsafe {
                            std::slice::from_raw_parts(
                                v.as_ptr().cast::<u8>(),
                                std::mem::size_of_val(v.as_slice()),
                            )
                        };
                        let (chunk, rest) = dest.split_at_mut(src.len());
                        chunk.copy_from_slice(src);
                        dest = rest;
                    }
                    ColStorage::Int(v) => {
                        for x in v {
                            let (chunk, rest) = dest.split_at_mut(8);
                            chunk.copy_from_slice(&(x as f64).to_ne_bytes());
                            dest = rest;
                        }
                    }
                    _ => unreachable!(),
                }
            }
            Ok(())
        })?;
        return Ok(array.call1(("d", raw))?.into_ptr());
    }

    let seq = new_seq(py, len, frozen)?;
    let mut index = 0;
    for part in all_parts {
        match part {
            ColStorage::Unset => {}
            ColStorage::Float(v) => {
                for x in v {
                    let obj = unsafe { new_py_f64(py, x)? };
                    unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                    index += 1;
                }
            }
            ColStorage::Int(v) => {
                for x in v {
                    let obj = unsafe { new_py_f64(py, x as f64)? };
                    unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                    index += 1;
                }
            }
            _ => unreachable!(),
        }
    }
    Ok(seq.into_ptr())
}

fn finish_promoted_str<'py>(
    py: Python<'py>,
    all_parts: Vec<ColStorage>,
    len: usize,
    source: &[u8],
    frozen: bool,
) -> PyResult<*mut ffi::PyObject> {
    if frozen {
        finish_promoted_str_inner::<true>(py, all_parts, len, source)
    } else {
        finish_promoted_str_inner::<false>(py, all_parts, len, source)
    }
}

fn finish_promoted_str_inner<'py, const FROZEN: bool>(
    py: Python<'py>,
    all_parts: Vec<ColStorage>,
    len: usize,
    source: &[u8],
) -> PyResult<*mut ffi::PyObject> {
    let seq = new_seq(py, len, FROZEN)?;
    let seq_ptr = seq.as_ptr();
    let mut ibuf = itoa::Buffer::new();
    let mut fbuf = [0u8; 32];
    let true_str =
        unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, new_compact_ascii_str(py, b"true")?)? };
    let false_str =
        unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, new_compact_ascii_str(py, b"false")?)? };
    let true_ptr = true_str.as_ptr();
    let false_ptr = false_str.as_ptr();
    let mut index = 0;
    for part in all_parts {
        match part {
            ColStorage::Unset => {}
            ColStorage::AllNone(n) => {
                for _ in 0..n {
                    unsafe { set_seq_item_unchecked(seq_ptr, index, new_py_none(py), FROZEN) };
                    index += 1;
                }
            }
            ColStorage::Int(v) => {
                for x in v {
                    let s = ibuf.format(x).as_bytes();
                    let obj = unsafe { new_compact_ascii_str(py, s)? };
                    unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
                    index += 1;
                }
            }
            ColStorage::Float(v) => {
                for x in v {
                    let s = crate::core::float_fmt::format_f64_py(x, &mut fbuf);
                    let obj = unsafe { new_compact_ascii_str(py, s)? };
                    unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
                    index += 1;
                }
            }
            ColStorage::Bool(v) => {
                for b in v {
                    let ptr = if b != 0 { true_ptr } else { false_ptr };
                    unsafe {
                        ffi::Py_INCREF(ptr);
                        set_seq_item_unchecked(seq_ptr, index, ptr, FROZEN);
                    }
                    index += 1;
                }
            }
            ColStorage::Str(mut strings) => {
                if let Some(worker) = strings.worker.take() {
                    index = worker.fill(py, &seq, index, source, &strings, FROZEN, None)?;
                    continue;
                }
                let ascii = strings.known_ascii || strings.bytes.is_ascii();
                let raw = strings.bytes.as_slice();
                let mut start = 0usize;
                if ascii {
                    for &end in &strings.ends {
                        let obj = if end == usize::MAX {
                            new_py_none(py)
                        } else {
                            let slice = unsafe { raw.get_unchecked(start..end) };
                            start = end;
                            unsafe { new_compact_ascii_str(py, slice)? }
                        };
                        unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
                        index += 1;
                    }
                } else {
                    for &end in &strings.ends {
                        let obj = if end == usize::MAX {
                            new_py_none(py)
                        } else {
                            let slice = unsafe { raw.get_unchecked(start..end) };
                            start = end;
                            unsafe { new_field_str(py, slice, false)? }
                        };
                        unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
                        index += 1;
                    }
                }
            }
            ColStorage::Mixed { items, .. } => {
                for item in items {
                    let obj = match item {
                        ColVal::None => new_py_none(py),
                        ColVal::Int(x) => unsafe {
                            new_compact_ascii_str(py, ibuf.format(x).as_bytes())?
                        },
                        ColVal::BigInt(b) => unsafe { new_compact_ascii_str(py, &b)? },
                        ColVal::Float(x) => unsafe {
                            new_compact_ascii_str(
                                py,
                                crate::core::float_fmt::format_f64_py(x, &mut fbuf),
                            )?
                        },
                        ColVal::Bool(b) => {
                            let ptr = if b { true_ptr } else { false_ptr };
                            unsafe { ffi::Py_INCREF(ptr) };
                            ptr
                        }
                        ColVal::Str(b) => unsafe { new_py_str(py, &b)? },
                    };
                    unsafe { set_seq_item_unchecked(seq_ptr, index, obj, FROZEN) };
                    index += 1;
                }
            }
        }
    }
    Ok(seq.into_ptr())
}

fn finish_mixed_parts<'py>(
    py: Python<'py>,
    all_parts: Vec<ColStorage>,
    len: usize,
    frozen: bool,
) -> PyResult<*mut ffi::PyObject> {
    let seq = new_seq(py, len, frozen)?;
    let mut index = 0;
    for part in all_parts {
        match part {
            ColStorage::Unset => {}
            ColStorage::AllNone(n) => {
                for _ in 0..n {
                    unsafe { set_seq_item_unchecked(seq.as_ptr(), index, new_py_none(py), frozen) };
                    index += 1;
                }
            }
            ColStorage::Int(v) => {
                for x in v {
                    let obj = unsafe { new_py_i64(py, x)? };
                    unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                    index += 1;
                }
            }
            ColStorage::Float(v) => {
                for x in v {
                    let obj = unsafe { new_py_f64(py, x)? };
                    unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                    index += 1;
                }
            }
            ColStorage::Bool(v) => {
                for b in v {
                    unsafe {
                        set_seq_item_unchecked(seq.as_ptr(), index, new_py_bool(b != 0), frozen)
                    };
                    index += 1;
                }
            }
            ColStorage::Str(strings) => {
                for value in strings.values() {
                    let obj = match value {
                        Some(bytes) => unsafe { new_py_str(py, bytes)? },
                        None => new_py_none(py),
                    };
                    unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                    index += 1;
                }
            }
            ColStorage::Mixed { items, .. } => {
                for item in items {
                    let obj = match item {
                        ColVal::None => new_py_none(py),
                        ColVal::Int(x) => unsafe { new_py_i64(py, x)? },
                        ColVal::BigInt(b) => unsafe { new_py_bigint(py, &b)? },
                        ColVal::Float(x) => unsafe { new_py_f64(py, x)? },
                        ColVal::Bool(b) => unsafe { new_py_bool(b) },
                        ColVal::Str(b) => unsafe { new_py_str(py, &b)? },
                    };
                    unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
                    index += 1;
                }
            }
        }
    }
    Ok(seq.into_ptr())
}

/// Strided O(1) sample across all partitions of a `Str` column to detect
/// medium-to-high cardinality repetition (e.g. 1k–65k distinct short ASCII values)
/// that a contiguous 512-row prefix sample misses.
fn detect_short_ascii_cache(
    all_parts: &[ColStorage],
    total_len: usize,
    source: &[u8],
) -> Option<ShortAsciiCache> {
    if total_len < 4096 {
        return None;
    }
    let mut has_source = false;
    for part in all_parts {
        if let ColStorage::Str(strings) = part {
            match strings.worker.as_deref() {
                Some(WorkerStrings::Source(sf)) => {
                    if !sf.is_ascii() {
                        return None;
                    }
                    has_source = true;
                }
                Some(WorkerStrings::Small(_) | WorkerStrings::Repeated(_)) => return None,
                Some(WorkerStrings::Predecoded(_)) => return None,
                None => {}
            }
        }
    }
    if !has_source {
        return None;
    }

    const TOTAL_SAMPLES: usize = 2048;
    let mut seen_set: std::collections::HashSet<&[u8]> =
        std::collections::HashSet::with_capacity(TOTAL_SAMPLES);
    let mut sampled = 0usize;
    let mut repeats = 0usize;

    for part in all_parts {
        let ColStorage::Str(strings) = part else {
            continue;
        };
        let part_len = part.part_len();
        if part_len == 0 {
            continue;
        }
        let quota = ((part_len * TOTAL_SAMPLES) / total_len).max(1);
        if let Some(WorkerStrings::Source(sf)) = strings.worker.as_deref() {
            let ok = sf.sample_short_ascii(source, strings, quota, |slice| {
                if !slice.is_empty() {
                    sampled += 1;
                    if !seen_set.insert(slice) {
                        repeats += 1;
                    }
                }
            });
            if !ok {
                return None;
            }
        }
    }

    // Only enable when repetition is high enough that an L2-resident (<= 256 KB)
    // table delivers a strong net win over `PyUnicode_New` without TLB/drop overhead.
    if sampled < 64 || repeats * 8 < sampled {
        return None;
    }
    let slots = (seen_set.len().saturating_mul(4))
        .next_power_of_two()
        .clamp(1024, 16_384);
    Some(ShortAsciiCache::new(slots))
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
