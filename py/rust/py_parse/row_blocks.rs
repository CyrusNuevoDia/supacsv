use std::convert::Infallible;
#[cfg(not(target_arch = "wasm32"))]
use std::{sync::mpsc, thread};

use super::field_strings::ArenaStringCache;
use super::{
    FrozenDictFactory, HeaderMode, PyRowSink, is_range_ascii, new_py_bigint, new_py_bool,
    new_py_f64, new_py_i64, prescan_block_16b, py_from_borrowed_ptr,
};
use crate::core::cast::{AutoCast, autocast_unquoted, cast_number};
use crate::core::scanner::{
    Control, RowSink, ScanConfig, scan_csv, scan_csv_keep_empty_with_flags,
};
use crate::py_util::{
    OwnedPyVec, new_compact_ascii_str, new_field_str, new_py_str, py_from_owned_ptr,
};
use crate::py_writer::dict::dense;
use pyo3::{ffi, prelude::*};

unsafe extern "C" {
    fn _PyDict_SetItem_KnownHash(
        dict: *mut ffi::PyObject,
        key: *mut ffi::PyObject,
        value: *mut ffi::PyObject,
        hash: ffi::Py_hash_t,
    ) -> std::ffi::c_int;
}

const BLOCK_SIZE: usize = 256 * 1024;

#[derive(Copy, Clone)]
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub(super) enum Kind {
    Source,
    Escaped,
    StoreStr,
    StoreEscapedStr,
    ReuseStr,
    Null,
    Int,
    Float,
    StoreFloat,
    ReuseFloat,
    Bool,
    BigInt,
    PreUcs1,
    PreUcs2,
    PreUcs4,
}

#[derive(Clone)]
pub(super) struct ProjectionPlan {
    pub(super) keep_mask: Vec<bool>,
    pub(super) max_source_index: Option<usize>,
    pub(super) source_to_slot: Vec<usize>,
    pub(super) num_kept: usize,
    pub(super) output_slots: Vec<Option<usize>>,
}

impl ProjectionPlan {
    pub(super) fn from_projection(proj: &super::ColumnProjection) -> Self {
        let mut source_to_slot = vec![0usize; proj.keep_mask.len()];
        let mut num_kept = 0usize;
        for (col, &keep) in proj.keep_mask.iter().enumerate() {
            if keep {
                source_to_slot[col] = num_kept;
                num_kept += 1;
            }
        }
        let output_slots = proj
            .source_indices
            .iter()
            .map(|opt| opt.map(|src_col| source_to_slot[src_col]))
            .collect();
        Self {
            keep_mask: proj.keep_mask.clone(),
            max_source_index: proj.max_source_index,
            source_to_slot,
            num_kept,
            output_slots,
        }
    }
}

#[derive(Copy, Clone)]
pub(super) struct Schema {
    pub(super) header: bool,
    pub(super) width: Option<usize>,
    pub(super) cast: bool,
    pub(super) hint_rows: u8,
    pub(super) seen_str: u128,
    pub(super) seen_num: u128,
    pub(super) seen_other: u128,
    pub(super) likely_str: u128,
    pub(super) likely_num: u128,
}

impl Schema {
    pub(super) fn new(header: bool, width: Option<usize>, cast: bool) -> Self {
        Self {
            header,
            width,
            cast,
            hint_rows: 0,
            seen_str: 0,
            seen_num: 0,
            seen_other: 0,
            likely_str: 0,
            likely_num: 0,
        }
    }

    #[inline(always)]
    fn advance_hint_row(&mut self) {
        self.hint_rows += 1;
        if self.hint_rows == 32 {
            self.likely_num = self.seen_num & !self.seen_str & !self.seen_other;
            self.likely_str = self.seen_str & !self.seen_num & !self.seen_other;
        }
    }
}

pub(super) struct Block<'a, const LINES: bool> {
    pub(super) source: &'a [u8],
    pub(super) schema: Schema,
    pub(super) final_block: bool,
    pub(super) open_quote: bool,
    pub(super) is_ascii: bool,
    pub(super) non_ascii_blocks: Vec<u64>,
    pub(super) complete_bytes: usize,
    pub(super) row_ends: Vec<u32>,
    // Keeping kinds separate packs an integer, float or two u32 offsets into one word.
    pub(super) kinds: Vec<Kind>,
    pub(super) values: Vec<u64>,
    pub(super) escaped: Vec<u8>,
    pub(super) physical_lines: Vec<u32>,
    pub(super) embedded: u32,
    pub(super) complete_rows: usize,
    pub(super) requested_columns: Option<&'a [Vec<u8>]>,
    pub(super) projection: Option<std::sync::Arc<ProjectionPlan>>,
    pub(super) row_kept: Vec<(Kind, u64)>,
}

struct RecycledBuffers {
    row_ends: Vec<u32>,
    kinds: Vec<Kind>,
    values: Vec<u64>,
    escaped: Vec<u8>,
    physical_lines: Vec<u32>,
    non_ascii_blocks: Vec<u64>,
}

pub(super) const FLOAT_SLOTS: usize = 8192;

#[derive(Default)]
pub(super) struct BoxedNumbers {
    pub(super) small_ints: Vec<Py<PyAny>>,
    pub(super) floats: Vec<Option<Py<PyAny>>>,
    pub(super) empty_str: Option<Py<PyAny>>,
}

#[derive(Default)]
pub(super) struct RepeatedFloats {
    pub(super) columns: Vec<usize>,
    pub(super) tags: Vec<u64>,
}

impl RepeatedFloats {
    pub(super) fn sample<const LINES: bool>(block: &Block<'_, LINES>, input_len: usize) -> Self {
        let mut pool = Self::default();
        if input_len < 2 * 1024 * 1024 || !block.schema.cast || block.row_ends.len() < 128 {
            return pool;
        }
        #[derive(Default)]
        struct Sample {
            tags: Option<Box<[u64; 128]>>,
            seen: usize,
            hits: usize,
        }
        let mut columns: Vec<Sample> = Vec::new();
        let mut start = 0;
        for &end in block.row_ends.iter().take(1024) {
            let end = end as usize;
            let width = (end - start).min(128);
            if columns.len() < width {
                columns.resize_with(width, Sample::default);
            }
            for (col, sample) in columns[..width].iter_mut().enumerate() {
                if matches!(block.kinds[start + col], Kind::Float) {
                    let bits = block.values[start + col];
                    // Autocast only produces finite floats, leaving this NaN bit pattern free.
                    let tags = sample.tags.get_or_insert_with(|| Box::new([u64::MAX; 128]));
                    let slot = &mut tags[crate::core::float_slot::<128>(bits)];
                    sample.hits += usize::from(*slot == bits);
                    sample.seen += 1;
                    *slot = bits;
                }
            }
            start = end;
        }
        for (col, sample) in columns.iter().enumerate() {
            if sample.seen >= 128 && sample.hits * 32 >= sample.seen {
                pool.columns.push(col);
            }
        }
        if !pool.columns.is_empty() {
            pool.tags.resize(FLOAT_SLOTS, u64::MAX);
        }
        pool
    }

    pub(super) fn mark_repeats<const LINES: bool>(&mut self, block: &mut Block<'_, LINES>) {
        if self.columns.is_empty() {
            return;
        }
        // Only committed rows reach the consumer. Tokens from an open quoted
        // tail will be scanned again, so they cannot populate a shared slot yet.
        let mut start = 0;
        for &end in &block.row_ends {
            let end = end as usize;
            for &col in &self.columns {
                let i = start + col;
                if i >= end {
                    break;
                }
                if matches!(block.kinds[i], Kind::Float) {
                    let bits = block.values[i];
                    let slot = crate::core::float_slot::<FLOAT_SLOTS>(bits);
                    if self.tags[slot] == bits {
                        block.kinds[i] = Kind::ReuseFloat;
                        block.values[i] = slot as u64;
                    } else {
                        block.kinds[i] = Kind::StoreFloat;
                        self.tags[slot] = bits;
                    }
                }
            }
            start = end;
        }
    }
}

struct BlockBoxState {
    numbers: BoxedNumbers,
    string_columns: Vec<ArenaStringCache>,
    active_cache_mask: u128,
    header_hashes: Vec<ffi::Py_hash_t>,
    scratch_dict: Option<Py<PyAny>>,
    scratch_dense_verified: bool,
    dict_dense_verified: Option<bool>,
}

impl BlockBoxState {
    fn new(py: Python<'_>, cast_auto: bool) -> PyResult<Self> {
        let small_ints = if cast_auto {
            let mut ints = Vec::with_capacity(1030);
            for value in -5..=1024 {
                ints.push(unsafe { py_from_owned_ptr(py, new_py_i64(py, value)?) });
            }
            ints
        } else {
            Vec::new()
        };
        let numbers = BoxedNumbers {
            small_ints,
            floats: Vec::new(),
            empty_str: Some(unsafe { py_from_owned_ptr(py, new_py_str(py, b"")?) }),
        };
        Ok(Self {
            numbers,
            string_columns: Vec::new(),
            active_cache_mask: 0,
            header_hashes: Vec::new(),
            scratch_dict: None,
            scratch_dense_verified: false,
            dict_dense_verified: None,
        })
    }

    #[cold]
    fn init_string_columns(&mut self, width: usize) {
        let n = width.min(128);
        self.string_columns
            .resize_with(n, ArenaStringCache::probing);
        self.active_cache_mask = if n == 128 {
            u128::MAX
        } else {
            (1u128 << n) - 1
        };
    }

    #[cold]
    fn ensure_header_hashes(&mut self, header_keys: &[*mut ffi::PyObject]) {
        if self.header_hashes.len() == header_keys.len() {
            return;
        }
        self.header_hashes.clear();
        self.header_hashes.reserve(header_keys.len());
        for &key in header_keys {
            self.header_hashes.push(unsafe { ffi::PyObject_Hash(key) });
        }
    }
}

impl<'a, const LINES: bool> Block<'a, LINES> {
    #[allow(clippy::too_many_arguments)]
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(super) fn scan_reusing(
        source: &'a [u8],
        cfg: ScanConfig<'_>,
        schema: Schema,
        final_block: bool,
        row_ends: Vec<u32>,
        kinds: Vec<Kind>,
        values: Vec<u64>,
        escaped: Vec<u8>,
        non_ascii_blocks: Vec<u64>,
        requested_columns: Option<&'a [Vec<u8>]>,
        projection: Option<std::sync::Arc<ProjectionPlan>>,
    ) -> Self {
        Self::scan_reusing_with_lines(
            source,
            cfg,
            schema,
            final_block,
            row_ends,
            kinds,
            values,
            escaped,
            Vec::new(),
            non_ascii_blocks,
            requested_columns,
            projection,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn scan_reusing_with_lines(
        source: &'a [u8],
        cfg: ScanConfig<'_>,
        schema: Schema,
        final_block: bool,
        mut row_ends: Vec<u32>,
        mut kinds: Vec<Kind>,
        mut values: Vec<u64>,
        mut escaped: Vec<u8>,
        mut physical_lines: Vec<u32>,
        mut non_ascii_blocks: Vec<u64>,
        requested_columns: Option<&'a [Vec<u8>]>,
        projection: Option<std::sync::Arc<ProjectionPlan>>,
    ) -> Self {
        row_ends.clear();
        kinds.clear();
        values.clear();
        escaped.clear();
        physical_lines.clear();
        let flags = prescan_block_16b(source, &mut non_ascii_blocks);
        let est = source.len() / 12;
        if kinds.capacity() < est {
            kinds.reserve(est - kinds.capacity());
        }
        if values.capacity() < est {
            values.reserve(est - values.capacity());
        }
        if flags.has_quote && escaped.capacity() < source.len() / 2 {
            escaped.reserve(source.len() / 2 - escaped.capacity());
        }
        let num_kept = projection.as_ref().map_or(0, |p| p.num_kept);
        let mut block = Self {
            source,
            schema,
            final_block,
            open_quote: false,
            is_ascii: flags.is_ascii,
            non_ascii_blocks,
            complete_bytes: 0,
            row_ends,
            kinds,
            values,
            escaped,
            physical_lines,
            embedded: 0,
            complete_rows: 0,
            requested_columns,
            projection,
            row_kept: vec![(Kind::Null, 0); num_kept],
        };
        let Ok(()) =
            scan_csv_keep_empty_with_flags(source, cfg, flags.has_quote, flags.has_cr, &mut block);
        if final_block || !block.open_quote {
            block.complete_bytes = source.len();
        } else {
            if LINES {
                // Blank records after the last confirmed byte offset are replayed with the partial record.
                block.row_ends.truncate(block.complete_rows);
                block.physical_lines.truncate(block.complete_rows);
            }
            block.is_ascii =
                flags.is_ascii || is_range_ascii(&block.non_ascii_blocks, 0, block.complete_bytes);
        }
        block
    }

    #[inline]
    fn string_span(&mut self, bytes: &[u8]) -> (Kind, u64) {
        if bytes.is_empty() {
            return (Kind::Source, 0);
        }
        let offset = bytes
            .as_ptr()
            .addr()
            .wrapping_sub(self.source.as_ptr().addr());
        let (kind, start) = if offset <= self.source.len() - bytes.len() {
            (Kind::Source, offset)
        } else {
            // The scanner only uses separate storage to unescape quotes or join a quote's trailing text.
            let start = self.escaped.len();
            self.escaped.extend_from_slice(bytes);
            (Kind::Escaped, start)
        };
        (kind, ((start as u64) << 32) | bytes.len() as u64)
    }

    #[inline]
    fn bytes(&self, kind: Kind, word: u64) -> &[u8] {
        let source = if matches!(kind, Kind::Escaped | Kind::StoreEscapedStr) {
            self.escaped.as_slice()
        } else {
            self.source
        };
        let start = (word >> 32) as usize;
        &source[start..start + word as u32 as usize]
    }

    #[inline(always)]
    fn box_field_dict_nocache<const ASCII: bool>(
        &self,
        py: Python<'_>,
        kind: Kind,
        word: u64,
        numbers: &mut BoxedNumbers,
    ) -> PyResult<(*mut ffi::PyObject, bool)> {
        match kind {
            Kind::Source | Kind::StoreStr => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok((numbers.empty_str.as_ref().unwrap().as_ptr(), false));
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { self.source.get_unchecked(off..off + len) };
                let ptr = if ASCII || is_range_ascii(&self.non_ascii_blocks, off, off + len) {
                    unsafe { new_compact_ascii_str(py, bytes)? }
                } else {
                    unsafe { new_field_str(py, bytes, false)? }
                };
                Ok((ptr, true))
            }
            Kind::Escaped | Kind::StoreEscapedStr => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok((numbers.empty_str.as_ref().unwrap().as_ptr(), false));
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { self.escaped.get_unchecked(off..off + len) };
                let ptr = if ASCII {
                    unsafe { new_compact_ascii_str(py, bytes)? }
                } else {
                    unsafe { new_field_str(py, bytes, false)? }
                };
                Ok((ptr, true))
            }
            Kind::ReuseStr | Kind::PreUcs1 | Kind::PreUcs2 | Kind::PreUcs4 => {
                unreachable!("stream_blocks-only Kind")
            }
            Kind::Null => Ok((unsafe { ffi::Py_None() }, false)),
            Kind::Int => {
                let idx = word.wrapping_add(5);
                if idx < numbers.small_ints.len() as u64 {
                    Ok((numbers.small_ints[idx as usize].as_ptr(), false))
                } else {
                    Ok((unsafe { new_py_i64(py, word as i64)? }, true))
                }
            }
            Kind::Float => Ok((unsafe { new_py_f64(py, f64::from_bits(word))? }, true)),
            Kind::StoreFloat => {
                if numbers.floats.is_empty() {
                    numbers.floats.resize_with(FLOAT_SLOTS, || None);
                }
                let value = unsafe { new_py_f64(py, f64::from_bits(word))? };
                numbers.floats[crate::core::float_slot::<FLOAT_SLOTS>(word)] =
                    Some(unsafe { py_from_borrowed_ptr(py, value) });
                Ok((value, true))
            }
            Kind::ReuseFloat => Ok((
                numbers.floats[word as usize]
                    .as_ref()
                    .expect("producer populated the slot in a preceding field")
                    .as_ptr(),
                false,
            )),
            Kind::Bool => Ok((
                if word != 0 {
                    unsafe { ffi::Py_True() }
                } else {
                    unsafe { ffi::Py_False() }
                },
                false,
            )),
            Kind::BigInt => Ok((unsafe { new_py_bigint(py, self.bytes(kind, word))? }, true)),
        }
    }

    #[inline(always)]
    fn box_field_dict<const ASCII: bool>(
        &self,
        py: Python<'_>,
        col: usize,
        kind: Kind,
        word: u64,
        state: &mut BlockBoxState,
    ) -> PyResult<(*mut ffi::PyObject, bool)> {
        match kind {
            Kind::Source | Kind::StoreStr => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok((state.numbers.empty_str.as_ref().unwrap().as_ptr(), false));
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { self.source.get_unchecked(off..off + len) };
                if len == 1 && (ASCII || bytes[0] < 128) {
                    let ptr = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
                    if ptr.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok((ptr, true));
                }
                if col < 128 && (state.active_cache_mask & (1u128 << col)) != 0 {
                    let field_ascii =
                        ASCII || is_range_ascii(&self.non_ascii_blocks, off, off + len);
                    let (ptr, owned, disabled) = unsafe {
                        let cache = state.string_columns.get_unchecked_mut(col);
                        if field_ascii {
                            cache.decode_maybe_borrowed::<true>(py, bytes)?
                        } else {
                            cache.decode_maybe_borrowed::<false>(py, bytes)?
                        }
                    };
                    if disabled {
                        state.active_cache_mask &= !(1u128 << col);
                    }
                    Ok((ptr, owned))
                } else {
                    let ptr = if ASCII || is_range_ascii(&self.non_ascii_blocks, off, off + len) {
                        unsafe { new_compact_ascii_str(py, bytes)? }
                    } else {
                        unsafe { new_field_str(py, bytes, false)? }
                    };
                    Ok((ptr, true))
                }
            }
            Kind::Escaped | Kind::StoreEscapedStr => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok((state.numbers.empty_str.as_ref().unwrap().as_ptr(), false));
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { self.escaped.get_unchecked(off..off + len) };
                if len == 1 && (ASCII || bytes[0] < 128) {
                    let ptr = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
                    if ptr.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok((ptr, true));
                }
                if col < 128 && (state.active_cache_mask & (1u128 << col)) != 0 {
                    let (ptr, owned, disabled) = unsafe {
                        let cache = state.string_columns.get_unchecked_mut(col);
                        if ASCII {
                            cache.decode_maybe_borrowed::<true>(py, bytes)?
                        } else {
                            cache.decode_maybe_borrowed::<false>(py, bytes)?
                        }
                    };
                    if disabled {
                        state.active_cache_mask &= !(1u128 << col);
                    }
                    Ok((ptr, owned))
                } else {
                    let ptr = if ASCII {
                        unsafe { new_compact_ascii_str(py, bytes)? }
                    } else {
                        unsafe { new_field_str(py, bytes, false)? }
                    };
                    Ok((ptr, true))
                }
            }
            Kind::ReuseStr | Kind::PreUcs1 | Kind::PreUcs2 | Kind::PreUcs4 => {
                unreachable!("stream_blocks-only Kind")
            }
            Kind::Null => Ok((unsafe { ffi::Py_None() }, false)),
            Kind::Int => {
                let idx = word.wrapping_add(5);
                if idx < state.numbers.small_ints.len() as u64 {
                    Ok((state.numbers.small_ints[idx as usize].as_ptr(), false))
                } else {
                    Ok((unsafe { new_py_i64(py, word as i64)? }, true))
                }
            }
            Kind::Float => Ok((unsafe { new_py_f64(py, f64::from_bits(word))? }, true)),
            Kind::StoreFloat => {
                if state.numbers.floats.is_empty() {
                    state.numbers.floats.resize_with(FLOAT_SLOTS, || None);
                }
                let value = unsafe { new_py_f64(py, f64::from_bits(word))? };
                state.numbers.floats[crate::core::float_slot::<FLOAT_SLOTS>(word)] =
                    Some(unsafe { py_from_borrowed_ptr(py, value) });
                Ok((value, true))
            }
            Kind::ReuseFloat => Ok((
                state.numbers.floats[word as usize]
                    .as_ref()
                    .expect("producer populated the slot in a preceding field")
                    .as_ptr(),
                false,
            )),
            Kind::Bool => Ok((
                if word != 0 {
                    unsafe { ffi::Py_True() }
                } else {
                    unsafe { ffi::Py_False() }
                },
                false,
            )),
            Kind::BigInt => Ok((unsafe { new_py_bigint(py, self.bytes(kind, word))? }, true)),
        }
    }

    #[inline(always)]
    fn box_field_owned<const ASCII: bool>(
        &self,
        py: Python<'_>,
        col: usize,
        kind: Kind,
        word: u64,
        state: &mut BlockBoxState,
    ) -> PyResult<*mut ffi::PyObject> {
        match kind {
            Kind::Source | Kind::StoreStr => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok(state
                        .numbers
                        .empty_str
                        .as_ref()
                        .unwrap()
                        .clone_ref(py)
                        .into_ptr());
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { self.source.get_unchecked(off..off + len) };
                if len == 1 && (ASCII || bytes[0] < 128) {
                    let ptr = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
                    if ptr.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok(ptr);
                }
                if col < 128 && (state.active_cache_mask & (1u128 << col)) != 0 {
                    let field_ascii =
                        ASCII || is_range_ascii(&self.non_ascii_blocks, off, off + len);
                    let (ptr, disabled) = unsafe {
                        let cache = state.string_columns.get_unchecked_mut(col);
                        if field_ascii {
                            cache.decode::<true>(py, bytes)?
                        } else {
                            cache.decode::<false>(py, bytes)?
                        }
                    };
                    if disabled {
                        state.active_cache_mask &= !(1u128 << col);
                    }
                    Ok(ptr)
                } else if ASCII || is_range_ascii(&self.non_ascii_blocks, off, off + len) {
                    unsafe { new_compact_ascii_str(py, bytes) }
                } else {
                    unsafe { new_field_str(py, bytes, false) }
                }
            }
            Kind::Escaped | Kind::StoreEscapedStr => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok(state
                        .numbers
                        .empty_str
                        .as_ref()
                        .unwrap()
                        .clone_ref(py)
                        .into_ptr());
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { self.escaped.get_unchecked(off..off + len) };
                if len == 1 && (ASCII || bytes[0] < 128) {
                    let ptr = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
                    if ptr.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok(ptr);
                }
                if col < 128 && (state.active_cache_mask & (1u128 << col)) != 0 {
                    let (ptr, disabled) = unsafe {
                        let cache = state.string_columns.get_unchecked_mut(col);
                        if ASCII {
                            cache.decode::<true>(py, bytes)?
                        } else {
                            cache.decode::<false>(py, bytes)?
                        }
                    };
                    if disabled {
                        state.active_cache_mask &= !(1u128 << col);
                    }
                    Ok(ptr)
                } else if ASCII {
                    unsafe { new_compact_ascii_str(py, bytes) }
                } else {
                    unsafe { new_field_str(py, bytes, false) }
                }
            }
            Kind::ReuseStr | Kind::PreUcs1 | Kind::PreUcs2 | Kind::PreUcs4 => {
                unreachable!("stream_blocks-only Kind")
            }
            Kind::Null => Ok(py.None().into_ptr()),
            Kind::Int => {
                let idx = word.wrapping_add(5);
                if idx < state.numbers.small_ints.len() as u64 {
                    Ok(state.numbers.small_ints[idx as usize]
                        .clone_ref(py)
                        .into_ptr())
                } else {
                    unsafe { new_py_i64(py, word as i64) }
                }
            }
            Kind::Float => unsafe { new_py_f64(py, f64::from_bits(word)) },
            Kind::StoreFloat => {
                if state.numbers.floats.is_empty() {
                    state.numbers.floats.resize_with(FLOAT_SLOTS, || None);
                }
                let value = unsafe { new_py_f64(py, f64::from_bits(word))? };
                state.numbers.floats[crate::core::float_slot::<FLOAT_SLOTS>(word)] =
                    Some(unsafe { py_from_borrowed_ptr(py, value) });
                Ok(value)
            }
            Kind::ReuseFloat => Ok(state.numbers.floats[word as usize]
                .as_ref()
                .expect("producer populated the slot in a preceding field")
                .clone_ref(py)
                .into_ptr()),
            Kind::Bool => Ok(unsafe { new_py_bool(word != 0) }),
            Kind::BigInt => unsafe { new_py_bigint(py, self.bytes(kind, word)) },
        }
    }

    fn append<const OBJECTS: bool, const ASCII: bool>(
        &self,
        sink: &mut PyRowSink<'_, false>,
        lines: &mut Option<(&mut usize, &mut Vec<usize>)>,
        state: &mut BlockBoxState,
    ) -> PyResult<()> {
        let py = sink.py;
        let mut start = 0;
        for (r, &end) in self.row_ends.iter().enumerate() {
            let end = end as usize;
            let row_start = start;
            let width = end - row_start;
            start = end;

            if OBJECTS && sink.need_header {
                sink.init_headers(
                    (row_start..end)
                        .map(|i| self.bytes(self.kinds[i], self.values[i]).to_vec())
                        .collect(),
                )?;
                state.ensure_header_hashes(&sink.header_keys.items);
                continue;
            }

            if state.string_columns.is_empty() && width > 0 {
                state.init_string_columns(width);
            }

            let kinds = &self.kinds[row_start..end];
            let values = &self.values[row_start..end];

            let row_ptr = if OBJECTS {
                let ncols = sink.header_keys.items.len();
                let w = width.min(ncols);
                if state.header_hashes.len() != ncols {
                    state.ensure_header_hashes(&sink.header_keys.items);
                }
                if let Some(ref fd) = sink.frozen_dict {
                    let scratch_ptr = if let Some(ref sd) = state.scratch_dict {
                        sd.as_ptr()
                    } else {
                        let template = sink
                            .dict_template
                            .as_ref()
                            .expect("bulk object rows have a template");
                        let copied = unsafe { ffi::PyDict_Copy(template.as_ptr()) };
                        if copied.is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        let obj = unsafe { py_from_owned_ptr(py, copied) };
                        let ptr = obj.as_ptr();
                        state.scratch_dense_verified = dense::supported(py)
                            && ncols > 0
                            && unsafe { dense::entries_mut(ptr, ncols) }.is_some_and(|entries| {
                                entries
                                    .iter()
                                    .zip(&sink.header_keys.items)
                                    .all(|(e, &k)| e.key == k)
                            });
                        state.scratch_dict = Some(obj);
                        ptr
                    };

                    if state.scratch_dense_verified
                        && let Some(entries) = unsafe { dense::entries_mut(scratch_ptr, ncols) }
                    {
                        let entries_ptr = entries.as_mut_ptr();
                        if state.active_cache_mask == 0 {
                            for col in 0..w {
                                let (val, owned) = self.box_field_dict_nocache::<ASCII>(
                                    py,
                                    kinds[col],
                                    values[col],
                                    &mut state.numbers,
                                )?;
                                unsafe {
                                    let slot = &mut (*entries_ptr.add(col)).value;
                                    let old = *slot;
                                    if !owned {
                                        if val == old {
                                            continue;
                                        }
                                        ffi::Py_INCREF(val);
                                    }
                                    *slot = val;
                                    if !old.is_null() {
                                        ffi::Py_DECREF(old);
                                    }
                                }
                            }
                        } else {
                            for col in 0..w {
                                let (val, owned) = self.box_field_dict::<ASCII>(
                                    py,
                                    col,
                                    kinds[col],
                                    values[col],
                                    state,
                                )?;
                                unsafe {
                                    let slot = &mut (*entries_ptr.add(col)).value;
                                    let old = *slot;
                                    if !owned {
                                        if val == old {
                                            continue;
                                        }
                                        ffi::Py_INCREF(val);
                                    }
                                    *slot = val;
                                    if !old.is_null() {
                                        ffi::Py_DECREF(old);
                                    }
                                }
                            }
                        }
                        if w < ncols {
                            let none_ptr = unsafe { ffi::Py_None() };
                            for col in w..ncols {
                                unsafe {
                                    let slot = &mut (*entries_ptr.add(col)).value;
                                    let old = *slot;
                                    if old != none_ptr {
                                        ffi::Py_INCREF(none_ptr);
                                        *slot = none_ptr;
                                        if !old.is_null() {
                                            ffi::Py_DECREF(old);
                                        }
                                    }
                                }
                            }
                        }
                        unsafe { fd.freeze_borrowed(py, scratch_ptr)? }
                    } else {
                        for col in 0..w {
                            let (val, owned) = self.box_field_dict::<ASCII>(
                                py,
                                col,
                                kinds[col],
                                values[col],
                                state,
                            )?;
                            let rc = unsafe {
                                _PyDict_SetItem_KnownHash(
                                    scratch_ptr,
                                    sink.header_keys.items[col],
                                    val,
                                    state.header_hashes[col],
                                )
                            };
                            if owned {
                                unsafe { ffi::Py_DECREF(val) };
                            }
                            if rc < 0 {
                                return Err(PyErr::fetch(py));
                            }
                        }
                        for col in w..ncols {
                            if unsafe {
                                _PyDict_SetItem_KnownHash(
                                    scratch_ptr,
                                    sink.header_keys.items[col],
                                    ffi::Py_None(),
                                    state.header_hashes[col],
                                )
                            } < 0
                            {
                                return Err(PyErr::fetch(py));
                            }
                        }
                        unsafe { fd.freeze_borrowed(py, scratch_ptr)? }
                    }
                } else {
                    let template = sink
                        .dict_template
                        .as_ref()
                        .expect("bulk object rows have a template");
                    let d = unsafe { ffi::PyDict_Copy(template.as_ptr()) };
                    if d.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    let row = unsafe { Bound::<PyAny>::from_owned_ptr(py, d) };
                    let verified = match state.dict_dense_verified {
                        Some(v) => v,
                        None => {
                            let v = dense::supported(py)
                                && ncols > 0
                                && unsafe { dense::entries_mut(d, ncols) }.is_some_and(|entries| {
                                    entries
                                        .iter()
                                        .zip(&sink.header_keys.items)
                                        .all(|(e, &k)| e.key == k)
                                });
                            state.dict_dense_verified = Some(v);
                            v
                        }
                    };
                    if verified && let Some(entries) = unsafe { dense::entries_mut(d, ncols) } {
                        let entries_ptr = entries.as_mut_ptr();
                        for col in 0..w {
                            let (val, owned) = self.box_field_dict::<ASCII>(
                                py,
                                col,
                                kinds[col],
                                values[col],
                                state,
                            )?;
                            unsafe {
                                let slot = &mut (*entries_ptr.add(col)).value;
                                let old = *slot;
                                if !owned {
                                    if val == old {
                                        continue;
                                    }
                                    ffi::Py_INCREF(val);
                                }
                                *slot = val;
                                if !old.is_null() {
                                    ffi::Py_DECREF(old);
                                }
                            }
                        }
                        row.into_ptr()
                    } else {
                        for col in 0..w {
                            let (val, owned) = self.box_field_dict::<ASCII>(
                                py,
                                col,
                                kinds[col],
                                values[col],
                                state,
                            )?;
                            let rc = unsafe {
                                _PyDict_SetItem_KnownHash(
                                    d,
                                    sink.header_keys.items[col],
                                    val,
                                    state.header_hashes[col],
                                )
                            };
                            if owned {
                                unsafe { ffi::Py_DECREF(val) };
                            }
                            if rc < 0 {
                                return Err(PyErr::fetch(py));
                            }
                        }
                        for col in w..ncols {
                            if unsafe {
                                _PyDict_SetItem_KnownHash(
                                    d,
                                    sink.header_keys.items[col],
                                    ffi::Py_None(),
                                    state.header_hashes[col],
                                )
                            } < 0
                            {
                                return Err(PyErr::fetch(py));
                            }
                        }
                        row.into_ptr()
                    }
                }
            } else if sink.frozen {
                let tuple = unsafe { ffi::PyTuple_New(width as ffi::Py_ssize_t) };
                if tuple.is_null() {
                    return Err(PyErr::fetch(py));
                }
                let row = unsafe { Bound::<PyAny>::from_owned_ptr(py, tuple) };
                for col in 0..width {
                    let val =
                        self.box_field_owned::<ASCII>(py, col, kinds[col], values[col], state)?;
                    unsafe { ffi::PyTuple_SET_ITEM(tuple, col as ffi::Py_ssize_t, val) };
                }
                row.into_ptr()
            } else {
                let list = unsafe { ffi::PyList_New(width as ffi::Py_ssize_t) };
                if list.is_null() {
                    return Err(PyErr::fetch(py));
                }
                let row = unsafe { Bound::<PyAny>::from_owned_ptr(py, list) };
                for col in 0..width {
                    let val =
                        self.box_field_owned::<ASCII>(py, col, kinds[col], values[col], state)?;
                    unsafe { ffi::PyList_SET_ITEM(list, col as ffi::Py_ssize_t, val) };
                }
                row.into_ptr()
            };

            sink.rows.push(row_ptr);
            sink.emitted += 1;
            if LINES && let Some((total, batch)) = lines.as_mut() {
                **total += self.physical_lines[r] as usize;
                batch.push(**total);
            }
        }
        Ok(())
    }
}

impl<const LINES: bool> RowSink for Block<'_, LINES> {
    type Error = Infallible;
    fn need_header(&self) -> bool {
        self.schema.header
    }
    fn keep_col(&self, col: usize) -> bool {
        if let Some(ref proj) = self.projection {
            return proj.keep_mask.get(col).copied().unwrap_or(false);
        }
        self.schema.width.is_none_or(|n| col < n)
    }
    fn max_keep_col(&self) -> Option<usize> {
        if let Some(ref proj) = self.projection {
            return proj.max_source_index;
        }
        self.schema.width.and_then(|w| w.checked_sub(1))
    }
    fn begin_row(&mut self) -> Result<(), Infallible> {
        if self.projection.is_some() {
            self.row_kept.fill((Kind::Null, 0));
        }
        Ok(())
    }
    fn unclosed_quote(&mut self) {
        self.open_quote = true;
    }

    fn count_embedded_lines(&mut self, record: &[u8]) {
        if LINES {
            self.embedded = crate::core::scanner::embedded_lines(record) as u32;
        }
        if !self.open_quote {
            self.complete_rows = self.row_ends.len() + 1;
            self.complete_bytes =
                record.as_ptr().addr() - self.source.as_ptr().addr() + record.len();
        }
    }

    #[inline]
    fn cell(&mut self, col: usize, bytes: &[u8], quoted: bool) -> Result<(), Infallible> {
        let (kind, word) = if self.schema.cast && !self.schema.header && !quoted {
            let cast = if bytes.is_empty() {
                AutoCast::Empty
            } else if self.schema.hint_rows >= 32 && col < 128 {
                let bit = 1u128 << col;
                if (self.schema.likely_num & bit) != 0 {
                    let first = bytes[0];
                    if first.wrapping_sub(b'0') <= 9 || matches!(first, b'-' | b'+' | b'.') {
                        cast_number(bytes)
                    } else if bytes == b"true" {
                        AutoCast::Bool(true)
                    } else if bytes == b"false" {
                        AutoCast::Bool(false)
                    } else {
                        AutoCast::Str(bytes)
                    }
                } else if (self.schema.likely_str & bit) != 0 {
                    let first = bytes[0];
                    if first > b'9' && first != b't' && first != b'f' {
                        AutoCast::Str(bytes)
                    } else {
                        let last = bytes[bytes.len() - 1];
                        if !last.is_ascii_digit() && last != b'.' && last != b'e' {
                            AutoCast::Str(bytes)
                        } else {
                            autocast_unquoted(bytes)
                        }
                    }
                } else {
                    autocast_unquoted(bytes)
                }
            } else {
                let res = autocast_unquoted(bytes);
                if col < 128 {
                    let bit = 1u128 << col;
                    match res {
                        AutoCast::Int(_) | AutoCast::Float(_) | AutoCast::BigInt(_) => {
                            self.schema.seen_num |= bit;
                        }
                        AutoCast::Str(_) => {
                            self.schema.seen_str |= bit;
                        }
                        AutoCast::Bool(_) => {
                            self.schema.seen_other |= bit;
                        }
                        AutoCast::Empty => {}
                    }
                }
                res
            };
            match cast {
                AutoCast::Int(v) => (Kind::Int, v as u64),
                AutoCast::Float(v) => (Kind::Float, v.to_bits()),
                AutoCast::Bool(v) => (Kind::Bool, v as u64),
                AutoCast::BigInt(v) => {
                    // Unquoted integers always refer to the scanner's source.
                    (Kind::BigInt, self.string_span(v).1)
                }
                AutoCast::Str(v) => self.string_span(v),
                AutoCast::Empty => (Kind::Source, 0),
            }
        } else {
            if self.schema.cast && !self.schema.header && self.schema.hint_rows < 32 && col < 128 {
                self.schema.seen_str |= 1u128 << col;
            }
            self.string_span(bytes)
        };
        if let Some(ref proj) = self.projection {
            let slot = proj.source_to_slot[col];
            self.row_kept[slot] = (kind, word);
        } else {
            self.kinds.push(kind);
            self.values.push(word);
        }
        Ok(())
    }

    fn end_row(&mut self, width: usize) -> Result<Control, Infallible> {
        if self.open_quote && !self.final_block {
            return Ok(Control::Stop);
        }
        if LINES || width != 0 {
            if LINES {
                self.physical_lines.push(1 + self.embedded);
                self.embedded = 0;
            }
            if let Some(ref proj) = self.projection {
                for &slot in &proj.output_slots {
                    let (k, w) = match slot {
                        Some(s) => self.row_kept[s],
                        None => (Kind::Null, 0),
                    };
                    self.kinds.push(k);
                    self.values.push(w);
                }
                self.row_ends.push(self.values.len() as u32);
                if self.schema.cast && self.schema.hint_rows < 32 {
                    self.schema.advance_hint_row();
                }
            } else {
                let row_start = self.row_ends.last().copied().unwrap_or(0) as usize;
                let row_end = self.values.len();
                self.row_ends.push(row_end as u32);
                if self.schema.header {
                    self.schema.header = false;
                    self.schema.width = Some(width);
                    if let Some(req) = self.requested_columns {
                        let hdrs: Vec<Vec<u8>> = (row_start..row_end)
                            .map(|i| self.bytes(self.kinds[i], self.values[i]).to_vec())
                            .collect();
                        let col_proj = super::ColumnProjection::from_headers(&hdrs, req);
                        let plan = std::sync::Arc::new(ProjectionPlan::from_projection(&col_proj));
                        self.row_kept.resize(plan.num_kept, (Kind::Null, 0));
                        self.projection = Some(plan);
                    }
                } else if self.schema.cast && self.schema.hint_rows < 32 {
                    self.schema.advance_hint_row();
                }
            }
        }
        Ok(Control::Continue)
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn parse(
    py: Python<'_>,
    data: &[u8],
    cfg: ScanConfig<'_>,
    header: HeaderMode,
    cast: bool,
    frozen: bool,
    frozen_dict: Option<FrozenDictFactory>,
) -> PyResult<Py<PyAny>> {
    let mut sink = PyRowSink::<false>::new(
        py,
        header,
        cast,
        None,
        None,
        None,
        (data.len() / 64).clamp(16, 262_144),
        frozen,
        frozen_dict,
    )?;
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(consumed) = parse_parallel(py, data, cfg, &mut sink)? {
        if consumed < data.len() {
            sink.source_is_ascii = data[consumed..].is_ascii();
            scan_csv(&data[consumed..], cfg, &mut sink)?;
        }
        return sink.take_all();
    }
    let consumed = process::<false>(data, cfg, BLOCK_SIZE, true, &mut sink, None)?;
    if consumed < data.len() {
        sink.source_is_ascii = data[consumed..].is_ascii();
        scan_csv(&data[consumed..], cfg, &mut sink)?;
    }
    sink.take_all()
}

#[cfg(not(target_arch = "wasm32"))]
fn parse_parallel(
    py: Python<'_>,
    data: &[u8],
    cfg: ScanConfig<'_>,
    sink: &mut PyRowSink<'_, false>,
) -> PyResult<Option<usize>> {
    const MIN_PER_WORKER: usize = 512 * 1024;
    const PREFIX_SAMPLE: usize = 32 * 1024;
    const WAVE_BYTES: usize = 16 * 1024 * 1024;
    const SINGLE_WAVE_MAX: usize = 24 * 1024 * 1024;

    let max_workers = data.len() / MIN_PER_WORKER;
    let workers = crate::core::worker_budget(usize::MAX, max_workers);
    if workers < 2 {
        return Ok(None);
    }
    let Some(sample_end) = super::columnar_chunks::next_unquoted_line_end(data, PREFIX_SAMPLE)
    else {
        return Ok(None);
    };

    let init_schema = Schema::new(
        sink.need_header,
        (!sink.need_header && sink.has_header).then_some(sink.header_keys.items.len()),
        sink.cast_auto,
    );
    let mut prefix_block = Block::<false>::scan_reusing(
        &data[..sample_end],
        cfg,
        init_schema,
        false,
        Vec::with_capacity(512),
        Vec::with_capacity(sample_end / 12),
        Vec::with_capacity(sample_end / 12),
        Vec::new(),
        Vec::new(),
        None,
        None,
    );
    if prefix_block.open_quote || prefix_block.complete_bytes != sample_end {
        return Ok(None);
    }
    if sink.need_header && prefix_block.schema.header {
        return Ok(None);
    }

    let mut state = BlockBoxState::new(py, sink.cast_auto)?;
    let mut floats = RepeatedFloats::sample(&prefix_block, data.len());
    floats.mark_repeats(&mut prefix_block);
    let schema = prefix_block.schema;
    if sink.has_header {
        if prefix_block.is_ascii {
            prefix_block.append::<true, true>(sink, &mut None, &mut state)?;
        } else {
            prefix_block.append::<true, false>(sink, &mut None, &mut state)?;
        }
    } else if prefix_block.is_ascii {
        prefix_block.append::<false, true>(sink, &mut None, &mut state)?;
    } else {
        prefix_block.append::<false, false>(sink, &mut None, &mut state)?;
    }
    drop(prefix_block);

    let mut offset = sample_end;
    while offset < data.len() {
        let remaining = &data[offset..];
        let (wave_len, is_last_wave) = if remaining.len() <= SINGLE_WAVE_MAX {
            (remaining.len(), true)
        } else if let Some(cut) =
            super::columnar_chunks::next_unquoted_line_end(remaining, WAVE_BYTES)
        {
            (cut, false)
        } else {
            (remaining.len(), true)
        };
        let wave = &remaining[..wave_len];
        let wave_workers =
            crate::core::worker_budget(usize::MAX, (wave.len() / MIN_PER_WORKER).max(1));
        let chunks = super::columnar_chunks::quote_aware_chunks(wave, wave_workers);
        let last_chunk = chunks.len() - 1;
        let mut blocks: Vec<Option<Block<'_, false>>> = (0..chunks.len()).map(|_| None).collect();

        py.detach(|| {
            crate::core::pool::run_mut_slice(&mut blocks, |i, slot| {
                let chunk = chunks[i];
                let final_block = is_last_wave && i == last_chunk;
                let block = Block::<false>::scan_reusing(
                    chunk,
                    cfg,
                    schema,
                    final_block,
                    Vec::with_capacity((chunk.len() / 64).max(64)),
                    Vec::with_capacity(chunk.len() / 12),
                    Vec::with_capacity(chunk.len() / 12),
                    Vec::new(),
                    Vec::new(),
                    None,
                    None,
                );
                if final_block || !block.open_quote {
                    *slot = Some(block);
                }
            });
        });

        if !blocks.iter().all(Option::is_some) {
            // Fall back to sequential scan_csv on the remaining tail.
            return Ok(Some(offset));
        }

        let has_floats = !floats.columns.is_empty();
        for mut block in blocks.into_iter().map(Option::unwrap) {
            if has_floats {
                floats.mark_repeats(&mut block);
            }
            if sink.has_header {
                if block.is_ascii {
                    block.append::<true, true>(sink, &mut None, &mut state)?;
                } else {
                    block.append::<true, false>(sink, &mut None, &mut state)?;
                }
            } else if block.is_ascii {
                block.append::<false, true>(sink, &mut None, &mut state)?;
            } else {
                block.append::<false, false>(sink, &mut None, &mut state)?;
            }
        }
        offset += wave_len;
    }

    Ok(Some(offset))
}

/// The splitter owns this buffer and has already applied BOM, skip and detection.
/// Retain the same key objects across reads, including duplicate header names.
#[allow(clippy::too_many_arguments, dead_code)]
pub(crate) fn stream_batch<const COMPLETE: bool>(
    py: Python<'_>,
    data: &[u8],
    cfg: ScanConfig<'_>,
    cast: bool,
    frozen: bool,
    frozen_dict: Option<&FrozenDictFactory>,
    keys: &[Py<PyAny>],
    template: Option<&Py<PyAny>>,
    lines: Option<(&mut usize, &mut Vec<usize>)>,
) -> PyResult<(usize, OwnedPyVec)> {
    let mut sink = PyRowSink::<false>::new(
        py,
        HeaderMode::None,
        cast,
        None,
        None,
        None,
        2048,
        frozen,
        frozen_dict.map(|fd| fd.clone_ref(py)),
    )?;
    sink.has_header = template.is_some();
    sink.dict_template = template.map(|d| d.clone_ref(py));
    sink.header_keys
        .items
        .extend(keys.iter().map(|key| key.clone_ref(py).into_ptr()));
    let consumed = if lines.is_some() {
        process::<true>(data, cfg, 32 * 1024, COMPLETE, &mut sink, lines)?
    } else {
        process::<false>(data, cfg, 32 * 1024, COMPLETE, &mut sink, None)?
    };
    Ok((
        consumed,
        std::mem::replace(&mut sink.rows, OwnedPyVec::with_capacity(0)),
    ))
}

#[cfg(target_arch = "wasm32")]
fn process<const LINES: bool>(
    data: &[u8],
    cfg: ScanConfig<'_>,
    block_size: usize,
    complete_input: bool,
    sink: &mut PyRowSink<'_, false>,
    mut lines: Option<(&mut usize, &mut Vec<usize>)>,
) -> PyResult<usize> {
    let py = sink.py;
    let mut schema = Schema::new(
        sink.need_header,
        (!sink.need_header && sink.has_header).then_some(sink.header_keys.items.len()),
        sink.cast_auto,
    );
    let mut state = BlockBoxState::new(py, sink.cast_auto)?;
    let mut remaining = data;
    let mut pool = None;
    let mut bufs = RecycledBuffers {
        row_ends: Vec::with_capacity(4096),
        kinds: Vec::with_capacity(block_size / 12),
        values: Vec::with_capacity(block_size / 12),
        escaped: Vec::new(),
        physical_lines: Vec::new(),
        non_ascii_blocks: Vec::new(),
    };
    while !remaining.is_empty() {
        let last = complete_input && remaining.len() <= block_size;
        let n = if last {
            remaining.len()
        } else {
            let Some(i) = memchr::memrchr(b'\n', &remaining[..remaining.len().min(block_size)])
            else {
                break;
            };
            i + 1
        };
        let mut block = Block::<LINES>::scan_reusing_with_lines(
            &remaining[..n],
            cfg,
            schema,
            last,
            bufs.row_ends,
            bufs.kinds,
            bufs.values,
            bufs.escaped,
            bufs.physical_lines,
            bufs.non_ascii_blocks,
            None,
            None,
        );
        let used = block.complete_bytes;
        if used == 0 {
            break;
        }
        let floats = pool.get_or_insert_with(|| RepeatedFloats::sample(&block, data.len()));
        floats.mark_repeats(&mut block);
        schema = block.schema;
        if sink.has_header {
            if block.is_ascii {
                block.append::<true, true>(sink, &mut lines, &mut state)?;
            } else {
                block.append::<true, false>(sink, &mut lines, &mut state)?;
            }
        } else if block.is_ascii {
            block.append::<false, true>(sink, &mut lines, &mut state)?;
        } else {
            block.append::<false, false>(sink, &mut lines, &mut state)?;
        }
        remaining = &remaining[used..];
        bufs = RecycledBuffers {
            row_ends: block.row_ends,
            kinds: block.kinds,
            values: block.values,
            escaped: block.escaped,
            physical_lines: block.physical_lines,
            non_ascii_blocks: block.non_ascii_blocks,
        };
    }
    Ok(data.len() - remaining.len())
}

#[cfg(not(target_arch = "wasm32"))]
fn process<const LINES: bool>(
    data: &[u8],
    cfg: ScanConfig<'_>,
    block_size: usize,
    complete_input: bool,
    sink: &mut PyRowSink<'_, false>,
    mut lines: Option<(&mut usize, &mut Vec<usize>)>,
) -> PyResult<usize> {
    let py = sink.py;
    let mut schema = Schema::new(
        sink.need_header,
        (!sink.need_header && sink.has_header).then_some(sink.header_keys.items.len()),
        sink.cast_auto,
    );
    let mut state = BlockBoxState::new(py, sink.cast_auto)?;
    let mut tail = data;
    thread::scope(|scope| -> PyResult<()> {
        let (tx, mut rx) = mpsc::sync_channel(2);
        let (recycle_tx, recycle_rx) = mpsc::channel::<RecycledBuffers>();
        let Ok(producer) = thread::Builder::new().spawn_scoped(scope, move || {
            let mut remaining = data;
            let mut pool = None;
            while !remaining.is_empty() {
                let last = complete_input && remaining.len() <= block_size;
                let n = if last {
                    remaining.len()
                } else {
                    let Some(i) =
                        memchr::memrchr(b'\n', &remaining[..remaining.len().min(block_size)])
                    else {
                        break;
                    };
                    i + 1
                };
                let bufs = recycle_rx.try_recv().unwrap_or_else(|_| RecycledBuffers {
                    row_ends: Vec::with_capacity(4096),
                    kinds: Vec::with_capacity(n / 12),
                    values: Vec::with_capacity(n / 12),
                    escaped: Vec::new(),
                    physical_lines: Vec::new(),
                    non_ascii_blocks: Vec::new(),
                });
                let mut block = Block::<LINES>::scan_reusing_with_lines(
                    &remaining[..n],
                    cfg,
                    schema,
                    last,
                    bufs.row_ends,
                    bufs.kinds,
                    bufs.values,
                    bufs.escaped,
                    bufs.physical_lines,
                    bufs.non_ascii_blocks,
                    None,
                    None,
                );
                let used = block.complete_bytes;
                if used == 0 {
                    break;
                }
                let floats = pool.get_or_insert_with(|| RepeatedFloats::sample(&block, data.len()));
                floats.mark_repeats(&mut block);
                schema = block.schema;
                if tx.send(block).is_err() {
                    break;
                }
                remaining = &remaining[used..];
            }
        }) else {
            return Ok(());
        };
        let result = (|| -> PyResult<()> {
            loop {
                let block = match rx.try_recv() {
                    Ok(block) => block,
                    Err(mpsc::TryRecvError::Disconnected) => break,
                    Err(mpsc::TryRecvError::Empty) => {
                        let receiver = &mut rx;
                        let Ok(block) = py.detach(move || receiver.recv()) else {
                            break;
                        };
                        block
                    }
                };
                if sink.has_header {
                    if block.is_ascii {
                        block.append::<true, true>(sink, &mut lines, &mut state)?;
                    } else {
                        block.append::<true, false>(sink, &mut lines, &mut state)?;
                    }
                } else if block.is_ascii {
                    block.append::<false, true>(sink, &mut lines, &mut state)?;
                } else {
                    block.append::<false, false>(sink, &mut lines, &mut state)?;
                }
                tail = &tail[block.complete_bytes..];
                let _ = recycle_tx.send(RecycledBuffers {
                    row_ends: block.row_ends,
                    kinds: block.kinds,
                    values: block.values,
                    escaped: block.escaped,
                    physical_lines: block.physical_lines,
                    non_ascii_blocks: block.non_ascii_blocks,
                });
            }
            Ok(())
        })();
        // On a Python allocation or decoding error the worker can be blocked sending its next block.
        drop(rx);
        drop(recycle_tx);
        let _ = producer.join();
        result
    })?;
    Ok(data.len() - tail.len())
}
