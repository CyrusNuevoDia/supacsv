#![cfg_attr(target_arch = "wasm32", allow(dead_code))]

use std::fs::File;
use std::io::{self, Read};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
#[cfg(not(target_arch = "wasm32"))]
use std::thread;

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};

use super::field_strings::ArenaStringCache;
use super::row_blocks::{
    Block, BoxedNumbers, FLOAT_SLOTS, Kind, ProjectionPlan, RepeatedFloats, Schema,
};
use super::{
    ColumnProjection, FrozenDictFactory, HeaderMode, is_range_ascii, new_py_bigint, new_py_bool,
    new_py_f64, new_py_i64, new_py_str_hashed, new_row_template, py_from_borrowed_ptr,
};
use crate::core::detect::{detect_delimiter, detect_newline, is_blank_ws};
use crate::core::scanner::ScanConfig;
use crate::core::skip::skip_rows;
use crate::py_util::{
    OwnedPyVec, dict_set_item_known_hash, new_compact_ascii_str, new_field_str, new_py_str,
    py_from_owned_ptr,
};
use crate::py_writer::dict::dense;

const FIRST_BLOCK_SIZE: usize = 128 * 1024;
const PRODUCER_BLOCK_SIZE: usize = 512 * 1024;
const PARALLEL_BLOCK_SIZE: usize = 256 * 1024;
const STREAM_DETECT_MIN_BYTES: usize = 4096;
const CHANNEL_CAPACITY: usize = 3;
const INITIAL_CACHE_SLOTS: usize = 64;
const CACHE_SLOTS: usize = 8192;
const CACHE_PROBE_EARLY_ROWS: u16 = 256;
const CACHE_PROBE_ROWS: u16 = 1024;

#[derive(Default)]
struct ProducerSlot {
    off: u32,
    len: u16, // 0 means empty slot (only 2..=256 byte strings are cached)
    tag: u16,
    id: u16,
}

enum StringAction {
    None,
    Store,
    Reuse(u16),
}

struct ProducerStringColumn {
    slots: Vec<ProducerSlot>,
    arena: Vec<u8>,
    seen: u16,
    hits: u16,
    occupied: u16,
    disabled: bool,
}

impl ProducerStringColumn {
    fn probing() -> Self {
        Self {
            slots: Vec::new(),
            arena: Vec::new(),
            seen: 0,
            hits: 0,
            occupied: 0,
            disabled: false,
        }
    }

    #[cold]
    fn grow_slots(&mut self) {
        let new_cap = match self.slots.len() {
            64 => 512,
            512 => 8192,
            _ => return,
        };
        let mut new_slots = Vec::new();
        new_slots.resize_with(new_cap, ProducerSlot::default);
        let mask = new_cap - 2;
        for slot in self.slots.drain(..) {
            if slot.len != 0 {
                let off = slot.off as usize;
                let len = slot.len as usize;
                let hash = ArenaStringCache::hash_key(&self.arena[off..off + len]);
                let base = ((hash >> 51) as usize) & mask;
                for idx in [base, base + 1] {
                    if new_slots[idx].len == 0 {
                        new_slots[idx] = slot;
                        break;
                    }
                }
            }
        }
        self.slots = new_slots;
    }

    #[inline(always)]
    fn probe_or_insert(&mut self, bytes: &[u8]) -> StringAction {
        let len = bytes.len();
        if self.disabled || !(2..=256).contains(&len) {
            return StringAction::None;
        }
        if self.slots.is_empty() {
            self.slots
                .resize_with(INITIAL_CACHE_SLOTS, ProducerSlot::default);
            self.arena.reserve(1024);
        }
        let hash = ArenaStringCache::hash_key(bytes);
        let mask = self.slots.len() - 2;
        let base = ((hash >> 51) as usize) & mask;
        let tag = (hash >> 35) as u16;
        let len16 = len as u16;
        let mut empty_idx: Option<usize> = None;
        for idx in [base, base + 1] {
            let slot = unsafe { self.slots.get_unchecked(idx) };
            if slot.len != 0 {
                if slot.len == len16 && slot.tag == tag {
                    let off = slot.off as usize;
                    if unsafe {
                        ArenaStringCache::bytes_eq(
                            self.arena.as_ptr().add(off),
                            bytes.as_ptr(),
                            len,
                        )
                    } {
                        if self.seen < CACHE_PROBE_ROWS {
                            self.seen += 1;
                            self.hits += 1;
                        }
                        return StringAction::Reuse(slot.id);
                    }
                }
            } else if empty_idx.is_none() {
                empty_idx = Some(idx);
            }
        }

        if self.seen < CACHE_PROBE_ROWS {
            self.seen += 1;
            if (self.seen == CACHE_PROBE_EARLY_ROWS && self.hits < 12)
                || (self.seen == CACHE_PROBE_ROWS && self.hits < 96)
            {
                self.disabled = true;
                self.slots = Vec::new();
                self.arena = Vec::new();
                return StringAction::None;
            }
        }
        if usize::from(self.occupied) >= CACHE_SLOTS {
            return StringAction::None;
        }
        if let Some(idx) = empty_idx
            && self.arena.len() + len <= u32::MAX as usize
        {
            let id = self.occupied;
            let slot = unsafe { self.slots.get_unchecked_mut(idx) };
            slot.off = self.arena.len() as u32;
            slot.len = len16;
            slot.tag = tag;
            slot.id = id;
            self.arena.extend_from_slice(bytes);
            self.occupied += 1;
            if usize::from(self.occupied) * 2 > self.slots.len() && self.slots.len() < CACHE_SLOTS {
                self.grow_slots();
            }
            return StringAction::Store;
        } else if empty_idx.is_none() && self.slots.len() < CACHE_SLOTS {
            self.grow_slots();
            let mask = self.slots.len() - 2;
            let base = ((hash >> 51) as usize) & mask;
            for idx in [base, base + 1] {
                if self.slots[idx].len == 0 && self.arena.len() + len <= u32::MAX as usize {
                    let id = self.occupied;
                    let slot = unsafe { self.slots.get_unchecked_mut(idx) };
                    slot.off = self.arena.len() as u32;
                    slot.len = len16;
                    slot.tag = tag;
                    slot.id = id;
                    self.arena.extend_from_slice(bytes);
                    self.occupied += 1;
                    return StringAction::Store;
                }
            }
        }
        StringAction::None
    }
}

#[derive(Default)]
struct ProducerStringPool {
    columns: Vec<ProducerStringColumn>,
    active_mask: u128,
}

impl ProducerStringPool {
    fn mark_block(&mut self, block: &mut OwnedBlock, skip_first_row: bool) {
        let mut row_iter = block.row_ends.iter().copied();
        let mut start = 0usize;
        if skip_first_row {
            let Some(end) = row_iter.next() else {
                return;
            };
            start = end as usize;
        }
        for end in row_iter {
            let end = end as usize;
            let width = end - start;
            if self.columns.is_empty() && width > 0 {
                let n = width.min(128);
                self.columns.resize_with(n, ProducerStringColumn::probing);
                self.active_mask = if n == 128 {
                    u128::MAX
                } else {
                    (1u128 << n) - 1
                };
            }
            if self.active_mask == 0 {
                return;
            }
            let max_col = width.min(self.columns.len());
            let mut mask = self.active_mask;
            while mask != 0 {
                let col = mask.trailing_zeros() as usize;
                mask &= mask - 1;
                if col >= max_col {
                    break;
                }
                let i = start + col;
                match block.kinds[i] {
                    Kind::Source => {
                        let word = block.values[i];
                        let len = word as u32 as usize;
                        if !(2..=256).contains(&len) {
                            continue;
                        }
                        let off = (word >> 32) as usize;
                        let bytes = unsafe { block.raw.get_unchecked(off..off + len) };
                        let col_pool = unsafe { self.columns.get_unchecked_mut(col) };
                        match col_pool.probe_or_insert(bytes) {
                            StringAction::None => {
                                if col_pool.disabled {
                                    self.active_mask &= !(1u128 << col);
                                }
                            }
                            StringAction::Store => {
                                block.kinds[i] = Kind::StoreStr;
                            }
                            StringAction::Reuse(id) => {
                                block.kinds[i] = Kind::ReuseStr;
                                block.values[i] = u64::from(id);
                            }
                        }
                    }
                    Kind::Escaped => {
                        let word = block.values[i];
                        let len = word as u32 as usize;
                        if !(2..=256).contains(&len) {
                            continue;
                        }
                        let off = (word >> 32) as usize;
                        let bytes = unsafe { block.escaped.get_unchecked(off..off + len) };
                        let col_pool = unsafe { self.columns.get_unchecked_mut(col) };
                        match col_pool.probe_or_insert(bytes) {
                            StringAction::None => {
                                if col_pool.disabled {
                                    self.active_mask &= !(1u128 << col);
                                }
                            }
                            StringAction::Store => {
                                block.kinds[i] = Kind::StoreEscapedStr;
                            }
                            StringAction::Reuse(id) => {
                                block.kinds[i] = Kind::ReuseStr;
                                block.values[i] = u64::from(id);
                            }
                        }
                    }
                    _ => {}
                }
            }
            start = end;
        }
    }
}

pub(crate) struct OwnedBlock {
    raw: Vec<u8>,
    is_ascii: bool,
    non_ascii_blocks: Vec<u64>,
    row_ends: Vec<u32>,
    kinds: Vec<Kind>,
    values: Vec<u64>,
    escaped: Vec<u8>,
    pre_u8: Vec<u8>,
    pre_u16: Vec<u16>,
    pre_u32: Vec<u32>,
}

impl OwnedBlock {
    fn new() -> Self {
        Self {
            raw: Vec::with_capacity(PRODUCER_BLOCK_SIZE + 4096),
            is_ascii: true,
            non_ascii_blocks: Vec::new(),
            row_ends: Vec::with_capacity(4096),
            kinds: Vec::with_capacity(PRODUCER_BLOCK_SIZE / 12),
            values: Vec::with_capacity(PRODUCER_BLOCK_SIZE / 12),
            escaped: Vec::new(),
            pre_u8: Vec::new(),
            pre_u16: Vec::new(),
            pre_u32: Vec::new(),
        }
    }

    fn clear_for_reuse(&mut self) {
        self.raw.clear();
        self.non_ascii_blocks.clear();
        self.row_ends.clear();
        self.kinds.clear();
        self.values.clear();
        self.escaped.clear();
        self.pre_u8.clear();
        self.pre_u16.clear();
        self.pre_u32.clear();
    }

    /// Pre-decode non-ASCII UTF-8 strings in this block outside the GIL so
    /// consumer boxing only performs `PyUnicode_New` + `memcpy`.
    fn predecode_non_ascii(&mut self) {
        if self.is_ascii {
            return;
        }
        let n = self.kinds.len();
        for i in 0..n {
            let kind = self.kinds[i];
            let (is_escaped, bytes) = match kind {
                Kind::Source => {
                    let word = self.values[i];
                    let len = word as u32 as usize;
                    if len == 0 {
                        continue;
                    }
                    let off = (word >> 32) as usize;
                    if is_range_ascii(&self.non_ascii_blocks, off, off + len) {
                        continue;
                    }
                    (false, unsafe { self.raw.get_unchecked(off..off + len) })
                }
                Kind::Escaped => {
                    let word = self.values[i];
                    let len = word as u32 as usize;
                    if len == 0 {
                        continue;
                    }
                    let off = (word >> 32) as usize;
                    let slice = unsafe { self.escaped.get_unchecked(off..off + len) };
                    if slice.is_ascii() {
                        continue;
                    }
                    (true, slice)
                }
                _ => continue,
            };
            let _ = is_escaped;
            let start32 = self.pre_u32.len();
            let Some((char_len, max_cp)) =
                crate::core::decode_utf8_to_u32(bytes, &mut self.pre_u32)
            else {
                continue;
            };
            if char_len <= u32::MAX as usize {
                if max_cp > 0xFFFF {
                    if start32 <= u32::MAX as usize {
                        self.kinds[i] = Kind::PreUcs4;
                        self.values[i] = ((start32 as u64) << 32) | (char_len as u64);
                        continue;
                    }
                } else if max_cp > 0xFF {
                    let off = self.pre_u16.len();
                    if off <= u32::MAX as usize {
                        self.pre_u16.reserve(char_len);
                        let mut d16 = unsafe { self.pre_u16.as_mut_ptr().add(off) };
                        for &cp in &self.pre_u32[start32..] {
                            unsafe {
                                d16.write(cp as u16);
                                d16 = d16.add(1);
                            }
                        }
                        unsafe { self.pre_u16.set_len(off + char_len) };
                        self.pre_u32.truncate(start32);
                        self.kinds[i] = Kind::PreUcs2;
                        self.values[i] = ((off as u64) << 32) | (char_len as u64);
                        continue;
                    }
                } else {
                    let off = self.pre_u8.len();
                    if off <= u32::MAX as usize {
                        self.pre_u8.reserve(char_len);
                        let mut d8 = unsafe { self.pre_u8.as_mut_ptr().add(off) };
                        for &cp in &self.pre_u32[start32..] {
                            unsafe {
                                d8.write(cp as u8);
                                d8 = d8.add(1);
                            }
                        }
                        unsafe { self.pre_u8.set_len(off + char_len) };
                        self.pre_u32.truncate(start32);
                        self.kinds[i] = Kind::PreUcs1;
                        self.values[i] = ((off as u64) << 32) | (char_len as u64);
                        continue;
                    }
                }
            }
            self.pre_u32.truncate(start32);
        }
    }

    #[inline(always)]
    fn bytes(&self, kind: Kind, word: u64) -> &[u8] {
        let source = if matches!(kind, Kind::Escaped | Kind::StoreEscapedStr) {
            self.escaped.as_slice()
        } else {
            self.raw.as_slice()
        };
        let start = (word >> 32) as usize;
        &source[start..start + word as u32 as usize]
    }
}

pub(crate) enum BlockStreamSource {
    File(File),
    Owned {
        data: Vec<u8>,
        offset: usize,
    },
    /// Raw slice into a pinned immutable Python object kept alive by the consumer
    /// until after the producer thread is joined.
    Borrowed {
        ptr: usize,
        len: usize,
        offset: usize,
    },
}

impl BlockStreamSource {
    fn read_into(&mut self, dst: &mut Vec<u8>, max_bytes: usize) -> io::Result<usize> {
        match self {
            BlockStreamSource::File(file) => {
                let start = dst.len();
                dst.resize(start + max_bytes, 0);
                let mut total = 0usize;
                while total < max_bytes {
                    match file.read(&mut dst[start + total..start + max_bytes]) {
                        Ok(0) => break,
                        Ok(n) => total += n,
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) => {
                            dst.truncate(start + total);
                            return Err(e);
                        }
                    }
                }
                dst.truncate(start + total);
                Ok(total)
            }
            BlockStreamSource::Owned { data, offset } => {
                let avail = data.len().saturating_sub(*offset);
                let n = avail.min(max_bytes);
                if n > 0 {
                    dst.extend_from_slice(&data[*offset..*offset + n]);
                    *offset += n;
                }
                Ok(n)
            }
            BlockStreamSource::Borrowed { ptr, len, offset } => {
                let avail = (*len).saturating_sub(*offset);
                let n = avail.min(max_bytes);
                if n > 0 {
                    let slice =
                        unsafe { std::slice::from_raw_parts((*ptr as *const u8).add(*offset), n) };
                    dst.extend_from_slice(slice);
                    *offset += n;
                }
                Ok(n)
            }
        }
    }
}

pub(crate) struct ProducerConfig {
    pub(crate) delimiter: Option<Vec<u8>>,
    pub(crate) newline: Option<Vec<u8>>,
    pub(crate) skip: usize,
    pub(crate) strip_bom: bool,
    pub(crate) need_header: bool,
    pub(crate) header_width: Option<usize>,
    pub(crate) cast_auto: bool,
    pub(crate) requested_columns: Option<Vec<Vec<u8>>>,
    pub(crate) explicit_headers: Option<Vec<Vec<u8>>>,
}

fn find_record_cut_exact(buf: &[u8], delim0: u8) -> Option<usize> {
    let len = buf.len();
    let mut i = 0usize;
    let mut end = 0usize;
    let mut in_quote = false;
    let mut at_field_start = true;
    while i < len {
        if in_quote {
            match memchr::memchr(b'"', &buf[i..]) {
                Some(rel) => {
                    let q = i + rel;
                    if q + 1 == len {
                        break;
                    }
                    if buf[q + 1] == b'"' {
                        i = q + 2;
                    } else {
                        in_quote = false;
                        at_field_start = false;
                        i = q + 1;
                    }
                }
                None => break,
            }
            continue;
        }
        if at_field_start && buf[i] == b'"' {
            in_quote = true;
            at_field_start = false;
            i += 1;
            continue;
        }
        match memchr::memchr3(delim0, b'\n', b'\r', &buf[i..]) {
            Some(rel) => {
                let h = i + rel;
                let ch = buf[h];
                if ch == delim0 {
                    at_field_start = true;
                    i = h + 1;
                } else if ch == b'\r' {
                    if h + 1 == len {
                        break;
                    }
                    i = h + if buf[h + 1] == b'\n' { 2 } else { 1 };
                    end = i;
                    at_field_start = true;
                } else {
                    i = h + 1;
                    end = i;
                    at_field_start = true;
                }
            }
            None => break,
        }
    }
    (end > 0).then_some(end)
}

#[inline]
fn find_record_cut(buf: &[u8], delim0: u8, standard_nl: bool) -> Option<usize> {
    if !standard_nl || matches!(delim0, b'"' | b'\r' | b'\n') {
        return None;
    }
    let complete = buf.strip_suffix(b"\r").unwrap_or(buf);
    let pos = memchr::memrchr2(b'\r', b'\n', complete)?;
    let cand = pos + 1;
    let slice = &buf[..cand];
    if memchr::memchr(b'"', slice).is_none() {
        return Some(cand);
    }
    if let Some(in_quote) = crate::core::scanner::strict_quote_state_simd(slice, delim0) {
        if !in_quote {
            return Some(cand);
        }
        return find_record_cut_exact(buf, delim0);
    }
    find_record_cut_exact(buf, delim0)
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn scan_owned_block(
    mut block: OwnedBlock,
    cut: usize,
    final_block: bool,
    scan_cfg: ScanConfig<'_>,
    schema: Schema,
    requested_columns: Option<&[Vec<u8>]>,
    projection: Option<Arc<ProjectionPlan>>,
) -> (OwnedBlock, usize, Schema, Option<Arc<ProjectionPlan>>) {
    let row_ends = std::mem::take(&mut block.row_ends);
    let kinds = std::mem::take(&mut block.kinds);
    let values = std::mem::take(&mut block.values);
    let escaped = std::mem::take(&mut block.escaped);
    let non_ascii_blocks = std::mem::take(&mut block.non_ascii_blocks);

    let scanned = Block::<false>::scan_reusing(
        &block.raw[..cut],
        scan_cfg,
        schema,
        final_block,
        row_ends,
        kinds,
        values,
        escaped,
        non_ascii_blocks,
        requested_columns,
        projection,
    );
    let used = scanned.complete_bytes;
    let next_schema = scanned.schema;
    let next_proj = scanned.projection;
    block.is_ascii = scanned.is_ascii;
    block.non_ascii_blocks = scanned.non_ascii_blocks;
    block.row_ends = scanned.row_ends;
    block.kinds = scanned.kinds;
    block.values = scanned.values;
    block.escaped = scanned.escaped;
    (block, used, next_schema, next_proj)
}

#[inline]
fn mark_owned_block_repeats(
    block: &mut OwnedBlock,
    float_pool: &mut RepeatedFloats,
    schema: Schema,
) {
    if float_pool.columns.is_empty() || block.row_ends.is_empty() {
        return;
    }
    let mut tmp = Block::<false> {
        source: &block.raw,
        schema,
        final_block: false,
        open_quote: false,
        is_ascii: block.is_ascii,
        non_ascii_blocks: Vec::new(),
        complete_bytes: 0,
        row_ends: std::mem::take(&mut block.row_ends),
        kinds: std::mem::take(&mut block.kinds),
        values: std::mem::take(&mut block.values),
        escaped: Vec::new(),
        physical_lines: Vec::new(),
        embedded: 0,
        complete_rows: 0,
        requested_columns: None,
        projection: None,
        row_kept: Vec::new(),
    };
    float_pool.mark_repeats(&mut tmp);
    block.row_ends = tmp.row_ends;
    block.kinds = tmp.kinds;
    block.values = tmp.values;
}

fn run_producer(
    mut source: BlockStreamSource,
    cfg: ProducerConfig,
    tx: mpsc::SyncSender<io::Result<OwnedBlock>>,
    recycle_rx: mpsc::Receiver<OwnedBlock>,
    stop: Arc<AtomicBool>,
) {
    let mut carry: Vec<u8> = Vec::with_capacity(PRODUCER_BLOCK_SIZE);
    let mut eof = false;

    // 1. Read initial data for BOM + skip + delimiter/newline detection.
    let bom_checked = !cfg.strip_bom;
    let mut skip_remaining = cfg.skip;
    let mut skip_in_quote = false;
    let mut skip_pending_cr = false;
    let mut seen_content = false;
    let delim_opt = cfg.delimiter;
    let nl_opt = cfg.newline;
    let requested_columns = cfg.requested_columns;
    let mut projection: Option<Arc<ProjectionPlan>> =
        match (&cfg.explicit_headers, &requested_columns) {
            (Some(hdrs), Some(req)) => {
                let col_proj = ColumnProjection::from_headers(hdrs, req);
                Some(Arc::new(ProjectionPlan::from_projection(&col_proj)))
            }
            _ => None,
        };

    let read_more = |src: &mut BlockStreamSource,
                     buf: &mut Vec<u8>,
                     eof: &mut bool,
                     target: usize|
     -> io::Result<()> {
        if *eof {
            return Ok(());
        }
        let n = src.read_into(buf, target)?;
        if n == 0 {
            *eof = true;
        }
        Ok(())
    };

    // Strip BOM if enabled.
    if !bom_checked {
        while carry.len() < 3 && !eof {
            if let Err(e) = read_more(&mut source, &mut carry, &mut eof, FIRST_BLOCK_SIZE) {
                let _ = tx.send(Err(e));
                return;
            }
        }
        if carry.starts_with(&[0xEF, 0xBB, 0xBF]) {
            carry.drain(..3);
        }
    }

    // Consume `skip` rows if requested (including any trailing \n after a chunk-ending \r).
    while skip_remaining > 0 || skip_pending_cr {
        if carry.is_empty() {
            if eof {
                return;
            }
            if let Err(e) = read_more(&mut source, &mut carry, &mut eof, FIRST_BLOCK_SIZE) {
                let _ = tx.send(Err(e));
                return;
            }
            if carry.is_empty() {
                return;
            }
        }
        let res = skip_rows(
            &carry,
            skip_remaining,
            skip_in_quote,
            skip_pending_cr,
            nl_opt.as_deref(),
        );
        skip_remaining = res.remaining;
        skip_in_quote = res.in_quote;
        skip_pending_cr = res.pending_cr;
        carry.drain(..res.offset);
        if stop.load(Ordering::Acquire) {
            return;
        }
    }

    // Buffer enough bytes for delimiter/newline auto-detection and leading whitespace check.
    while !eof {
        let needs_detect = (delim_opt.is_none() || nl_opt.is_none())
            && carry
                .iter()
                .position(|&b| b != b'\r' && b != b'\n')
                .map_or(0, |s| carry.len() - s)
                < STREAM_DETECT_MIN_BYTES;
        if !needs_detect && (seen_content || !is_blank_ws(&carry)) {
            break;
        }
        if let Err(e) = read_more(&mut source, &mut carry, &mut eof, FIRST_BLOCK_SIZE) {
            let _ = tx.send(Err(e));
            return;
        }
        if !is_blank_ws(&carry) {
            seen_content = true;
        }
        if stop.load(Ordering::Acquire) {
            return;
        }
    }

    if !seen_content && is_blank_ws(&carry) {
        return;
    }

    let nl_bytes = nl_opt.unwrap_or_else(|| detect_newline(&carry).as_bytes().to_vec());
    let delim_bytes = delim_opt.unwrap_or_else(|| detect_delimiter(&carry).as_bytes().to_vec());
    let scan_cfg = ScanConfig::new(&delim_bytes, &nl_bytes);

    let mut schema = Schema::new(cfg.need_header, cfg.header_width, cfg.cast_auto);
    let mut float_pool: Option<RepeatedFloats> = None;
    let mut string_pool = ProducerStringPool::default();
    let mut workers = 1usize;

    // 2. Scan and emit initial block(s) sequentially until schema header/float_pool are initialized
    //    so parallel workers never need to coordinate header width or startup latency stays minimal.
    while !stop.load(Ordering::Acquire) {
        let mut block = match recycle_rx.try_recv() {
            Ok(mut b) => {
                b.clear_for_reuse();
                b
            }
            Err(_) => OwnedBlock::new(),
        };

        std::mem::swap(&mut block.raw, &mut carry);
        carry.clear();

        if !eof && block.raw.len() < FIRST_BLOCK_SIZE {
            let to_read = FIRST_BLOCK_SIZE - block.raw.len();
            if let Err(e) = read_more(&mut source, &mut block.raw, &mut eof, to_read) {
                let _ = tx.send(Err(e));
                return;
            }
        }

        if block.raw.is_empty() {
            return;
        }

        let (cut, final_block) = if eof {
            (block.raw.len(), true)
        } else {
            let complete = block.raw.strip_suffix(b"\r").unwrap_or(&block.raw);
            let Some(pos) = memchr::memrchr2(b'\r', b'\n', complete) else {
                std::mem::swap(&mut carry, &mut block.raw);
                if let Err(e) = read_more(&mut source, &mut carry, &mut eof, FIRST_BLOCK_SIZE) {
                    let _ = tx.send(Err(e));
                    return;
                }
                continue;
            };
            (pos + 1, false)
        };

        let had_header_row = schema.header;
        let (mut block, used, next_schema, next_proj) = scan_owned_block(
            block,
            cut,
            final_block,
            scan_cfg,
            schema,
            requested_columns.as_deref(),
            projection.clone(),
        );

        if used == 0 && !final_block {
            std::mem::swap(&mut carry, &mut block.raw);
            if let Err(e) = read_more(&mut source, &mut carry, &mut eof, PRODUCER_BLOCK_SIZE) {
                let _ = tx.send(Err(e));
                return;
            }
            continue;
        }

        projection = next_proj;
        if !block.row_ends.is_empty() {
            let mut tmp = Block::<false> {
                source: &block.raw,
                schema: next_schema,
                final_block,
                open_quote: false,
                is_ascii: block.is_ascii,
                non_ascii_blocks: Vec::new(),
                complete_bytes: used,
                row_ends: std::mem::take(&mut block.row_ends),
                kinds: std::mem::take(&mut block.kinds),
                values: std::mem::take(&mut block.values),
                escaped: Vec::new(),
                physical_lines: Vec::new(),
                embedded: 0,
                complete_rows: 0,
                requested_columns: None,
                projection: None,
                row_kept: Vec::new(),
            };
            let floats = float_pool.get_or_insert_with(|| RepeatedFloats::sample(&tmp, usize::MAX));
            floats.mark_repeats(&mut tmp);
            block.row_ends = tmp.row_ends;
            block.kinds = tmp.kinds;
            block.values = tmp.values;

            string_pool.mark_block(&mut block, had_header_row);
        }
        schema = next_schema;

        if !schema.header && float_pool.is_some() {
            // Parallelize scanning whenever the file continues past the first block:
            // unquoted cast-dense files scale with available_parallelism; quoted or
            // non-ASCII files use up to 4 workers so unescaping and UTF-8 pre-decoding
            // never bottleneck the GIL consumer.
            let has_quote =
                !block.escaped.is_empty() || memchr::memchr(b'"', &block.raw[..used]).is_some();
            if !has_quote && cfg.cast_auto && !block.kinds.is_empty() {
                let numeric_or_bool = block
                    .kinds
                    .iter()
                    .filter(|k| {
                        !matches!(
                            k,
                            Kind::Source
                                | Kind::Escaped
                                | Kind::StoreStr
                                | Kind::StoreEscapedStr
                                | Kind::ReuseStr
                                | Kind::PreUcs1
                                | Kind::PreUcs2
                                | Kind::PreUcs4
                        )
                    })
                    .count();
                if numeric_or_bool * 3 >= block.kinds.len() {
                    workers = crate::core::worker_budget(usize::MAX, usize::MAX);
                } else {
                    workers = crate::core::worker_budget(4, usize::MAX);
                }
            } else {
                workers = crate::core::worker_budget(4, usize::MAX);
            }
        }

        if used < block.raw.len() {
            carry.extend_from_slice(&block.raw[used..]);
        }

        if !block.row_ends.is_empty() && tx.send(Ok(block)).is_err() {
            return;
        }

        if eof && carry.is_empty() {
            return;
        }
        if !schema.header && float_pool.is_some() {
            break;
        }
    }

    if stop.load(Ordering::Acquire) || (eof && carry.is_empty()) {
        return;
    }

    let workers = if scan_cfg.standard_newline
        && scan_cfg.delim.len() == 1
        && !matches!(scan_cfg.delim[0], b'"' | b'\r' | b'\n')
    {
        workers
    } else {
        1
    };

    if workers <= 1 {
        while !stop.load(Ordering::Acquire) {
            let mut block = match recycle_rx.try_recv() {
                Ok(mut b) => {
                    b.clear_for_reuse();
                    b
                }
                Err(_) => OwnedBlock::new(),
            };
            std::mem::swap(&mut block.raw, &mut carry);
            carry.clear();
            if !eof && block.raw.len() < PRODUCER_BLOCK_SIZE {
                let to_read = PRODUCER_BLOCK_SIZE - block.raw.len();
                if let Err(e) = read_more(&mut source, &mut block.raw, &mut eof, to_read) {
                    let _ = tx.send(Err(e));
                    return;
                }
            }
            if block.raw.is_empty() {
                break;
            }
            let (cut, final_block) = if eof {
                (block.raw.len(), true)
            } else {
                let complete = block.raw.strip_suffix(b"\r").unwrap_or(&block.raw);
                let Some(pos) = memchr::memrchr2(b'\r', b'\n', complete) else {
                    std::mem::swap(&mut carry, &mut block.raw);
                    if let Err(e) =
                        read_more(&mut source, &mut carry, &mut eof, PRODUCER_BLOCK_SIZE)
                    {
                        let _ = tx.send(Err(e));
                        return;
                    }
                    continue;
                };
                (pos + 1, false)
            };
            let (mut block, used, next_schema, _) = scan_owned_block(
                block,
                cut,
                final_block,
                scan_cfg,
                schema,
                None,
                projection.clone(),
            );
            if used == 0 && !final_block {
                std::mem::swap(&mut carry, &mut block.raw);
                if let Err(e) = read_more(&mut source, &mut carry, &mut eof, PRODUCER_BLOCK_SIZE) {
                    let _ = tx.send(Err(e));
                    return;
                }
                continue;
            }
            schema = next_schema;
            if let Some(ref mut floats) = float_pool {
                mark_owned_block_repeats(&mut block, floats, schema);
            }
            string_pool.mark_block(&mut block, false);
            if used < block.raw.len() {
                carry.extend_from_slice(&block.raw[used..]);
            }
            if !block.row_ends.is_empty() && tx.send(Ok(block)).is_err() {
                return;
            }
            if eof && carry.is_empty() {
                break;
            }
        }
    } else {
        #[cfg(not(target_arch = "wasm32"))]
        {
            // 3. Parallel multi-worker block scanning with round-robin exact ordering.
            #[allow(clippy::large_enum_variant)]
            enum WorkMsg {
                Block {
                    block: OwnedBlock,
                    cut: usize,
                    final_block: bool,
                },
                IoErr(io::Error),
            }

            let delim0 = scan_cfg.delim[0];
            let standard_nl = scan_cfg.standard_newline;
            let stop_ref = &stop;

            thread::scope(|scope| {
                let mut work_txs = Vec::with_capacity(workers);
                let mut done_rxs = Vec::with_capacity(workers);

                for _ in 0..workers {
                    let (w_tx, w_rx) = mpsc::sync_channel::<WorkMsg>(0);
                    let (d_tx, d_rx) = mpsc::sync_channel::<io::Result<OwnedBlock>>(1);
                    let worker_proj = projection.clone();
                    work_txs.push(w_tx);
                    done_rxs.push(d_rx);
                    scope.spawn(move || {
                        while let Ok(msg) = w_rx.recv() {
                            if stop_ref.load(Ordering::Acquire) {
                                break;
                            }
                            match msg {
                                WorkMsg::IoErr(e) => {
                                    let _ = d_tx.send(Err(e));
                                    break;
                                }
                                WorkMsg::Block {
                                    block,
                                    cut,
                                    final_block,
                                } => {
                                    let (mut scanned_block, _, _, _) = scan_owned_block(
                                        block,
                                        cut,
                                        final_block,
                                        scan_cfg,
                                        schema,
                                        None,
                                        worker_proj.clone(),
                                    );
                                    if !scanned_block.is_ascii {
                                        scanned_block.predecode_non_ascii();
                                    }
                                    if d_tx.send(Ok(scanned_block)).is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                    });
                }

                let (seq_recycle_tx, seq_recycle_rx) = mpsc::channel::<OwnedBlock>();
                scope.spawn(move || {
                    let mut next_w = 0usize;
                    while !stop_ref.load(Ordering::Acquire) {
                        let mut block =
                            match recycle_rx.try_recv().or_else(|_| seq_recycle_rx.try_recv()) {
                                Ok(mut b) => {
                                    b.clear_for_reuse();
                                    b
                                }
                                Err(_) => OwnedBlock::new(),
                            };
                        std::mem::swap(&mut block.raw, &mut carry);
                        carry.clear();

                        if !eof && block.raw.len() < PARALLEL_BLOCK_SIZE {
                            let to_read = PARALLEL_BLOCK_SIZE - block.raw.len();
                            if let Err(e) =
                                read_more(&mut source, &mut block.raw, &mut eof, to_read)
                            {
                                let _ = work_txs[next_w].send(WorkMsg::IoErr(e));
                                return;
                            }
                        }
                        if block.raw.is_empty() {
                            break;
                        }

                        let (cut, final_block) = if eof {
                            (block.raw.len(), true)
                        } else {
                            let Some(cut) = find_record_cut(&block.raw, delim0, standard_nl) else {
                                std::mem::swap(&mut carry, &mut block.raw);
                                if let Err(e) = read_more(
                                    &mut source,
                                    &mut carry,
                                    &mut eof,
                                    PARALLEL_BLOCK_SIZE,
                                ) {
                                    let _ = work_txs[next_w].send(WorkMsg::IoErr(e));
                                    return;
                                }
                                continue;
                            };
                            (cut, false)
                        };

                        if cut < block.raw.len() {
                            carry.extend_from_slice(&block.raw[cut..]);
                        }

                        if work_txs[next_w]
                            .send(WorkMsg::Block {
                                block,
                                cut,
                                final_block,
                            })
                            .is_err()
                        {
                            return;
                        }
                        next_w += 1;
                        if next_w == workers {
                            next_w = 0;
                        }

                        if eof && carry.is_empty() {
                            break;
                        }
                    }
                });

                let mut next_w = 0usize;
                while !stop_ref.load(Ordering::Acquire) {
                    let Ok(res) = done_rxs[next_w].recv() else {
                        break;
                    };
                    next_w += 1;
                    if next_w == workers {
                        next_w = 0;
                    }
                    match res {
                        Ok(mut block) => {
                            if block.row_ends.is_empty() {
                                let _ = seq_recycle_tx.send(block);
                                continue;
                            }
                            if let Some(ref mut floats) = float_pool {
                                mark_owned_block_repeats(&mut block, floats, schema);
                            }
                            string_pool.mark_block(&mut block, false);
                            if tx.send(Ok(block)).is_err() {
                                stop_ref.store(true, Ordering::Release);
                                break;
                            }
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e));
                            stop_ref.store(true, Ordering::Release);
                            break;
                        }
                    }
                }
                drop(done_rxs);
            });
        }
    }
}

pub(crate) enum FastRowStep {
    Row(*mut ffi::PyObject),
    NeedBlock,
    Eof,
}

pub(crate) struct BlockStreamConsumer {
    rx: Option<mpsc::Receiver<io::Result<OwnedBlock>>>,
    recycle_tx: Option<mpsc::Sender<OwnedBlock>>,
    stop: Arc<AtomicBool>,
    #[cfg(not(target_arch = "wasm32"))]
    handle: Option<thread::JoinHandle<()>>,
    current: Option<OwnedBlock>,
    row_idx: usize,
    field_start: usize,
    str_pools: Vec<Vec<Py<PyAny>>>,
    numbers: BoxedNumbers,
    scratch_dict: Option<Py<PyAny>>,
    scratch_dense_verified: bool,
    dict_dense_verified: Option<bool>,
}

impl BlockStreamConsumer {
    pub(crate) fn spawn(
        py: Python<'_>,
        source: BlockStreamSource,
        cfg: ProducerConfig,
    ) -> PyResult<Self> {
        let small_ints = if cfg.cast_auto {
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

        #[cfg(target_arch = "wasm32")]
        {
            let _ = (py, source, cfg, numbers);
            Err(pyo3::exceptions::PyRuntimeError::new_err(
                "background stream producer is disabled on wasm32",
            ))
        }

        #[cfg(not(target_arch = "wasm32"))]
        {
            let (tx, rx) = mpsc::sync_channel(CHANNEL_CAPACITY);
            let (recycle_tx, recycle_rx) = mpsc::channel();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_bg = Arc::clone(&stop);

            let handle = thread::Builder::new()
                .name("supacsv-stream".into())
                .spawn(move || run_producer(source, cfg, tx, recycle_rx, stop_bg))
                .map_err(PyErr::from)?;

            Ok(Self {
                rx: Some(rx),
                recycle_tx: Some(recycle_tx),
                stop,
                handle: Some(handle),
                current: None,
                row_idx: 0,
                field_start: 0,
                str_pools: Vec::new(),
                numbers,
                scratch_dict: None,
                scratch_dense_verified: false,
                dict_dense_verified: None,
            })
        }
    }

    pub(crate) fn close(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.rx = None;
        self.recycle_tx = None;
        self.current = None;
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
        self.str_pools.clear();
        self.numbers.small_ints.clear();
        self.numbers.floats.clear();
        self.numbers.empty_str = None;
        self.scratch_dict = None;
        self.scratch_dense_verified = false;
        self.dict_dense_verified = None;
    }

    pub(crate) fn visit(&self, visit: &PyVisit<'_>) -> Result<(), PyTraverseError> {
        if let Some(ref d) = self.scratch_dict {
            visit.call(d)?;
        }
        Ok(())
    }

    fn recycle_current(&mut self) {
        if let Some(block) = self.current.take()
            && let Some(ref tx) = self.recycle_tx
        {
            let _ = tx.send(block);
        }
        self.row_idx = 0;
        self.field_start = 0;
    }

    /// Try to pull the next block without releasing the GIL.
    /// Returns `Ok(true)` if a block was loaded, `Ok(false)` on EOF, or `Err(None)` if channel is empty.
    pub(crate) fn try_pull_block(&mut self) -> Result<bool, Option<PyErr>> {
        self.recycle_current();
        let Some(ref rx) = self.rx else {
            return Ok(false);
        };
        match rx.try_recv() {
            Ok(Ok(block)) => {
                self.current = Some(block);
                Ok(true)
            }
            Ok(Err(io_err)) => {
                self.close();
                Err(Some(PyErr::from(io_err)))
            }
            Err(mpsc::TryRecvError::Disconnected) => {
                self.close();
                Ok(false)
            }
            Err(mpsc::TryRecvError::Empty) => Err(None),
        }
    }

    /// Block waiting for the next block with the GIL released.
    pub(crate) fn wait_pull_block(&mut self, py: Python<'_>) -> PyResult<bool> {
        self.recycle_current();
        let Some(rx) = self.rx.take() else {
            return Ok(false);
        };
        let (rx, res) = py.detach(move || {
            let res = rx.recv();
            (rx, res)
        });
        self.rx = Some(rx);
        match res {
            Ok(Ok(block)) => {
                self.current = Some(block);
                Ok(true)
            }
            Ok(Err(io_err)) => {
                self.close();
                Err(PyErr::from(io_err))
            }
            Err(mpsc::RecvError) => {
                self.close();
                Ok(false)
            }
        }
    }

    /// Returns `(ptr, owned)` so `PyDict_SetItem` / `dense::entries_mut` can pass borrowed cached
    /// pointers directly without an extra `Py_INCREF` + `Py_DECREF` pair.
    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    fn box_field_dict<const ASCII: bool>(
        py: Python<'_>,
        block: &OwnedBlock,
        col: usize,
        kind: Kind,
        word: u64,
        numbers: &mut BoxedNumbers,
        str_pools: &mut Vec<Vec<Py<PyAny>>>,
    ) -> PyResult<(*mut ffi::PyObject, bool)> {
        match kind {
            Kind::ReuseStr => Ok((
                unsafe {
                    str_pools
                        .get_unchecked(col)
                        .get_unchecked(word as usize)
                        .as_ptr()
                },
                false,
            )),
            Kind::StoreStr => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                let bytes = unsafe { block.raw.get_unchecked(off..off + len) };
                let ptr = if ASCII || is_range_ascii(&block.non_ascii_blocks, off, off + len) {
                    unsafe { new_compact_ascii_str(py, bytes)? }
                } else {
                    unsafe { new_field_str(py, bytes, false)? }
                };
                if str_pools.len() <= col {
                    str_pools.resize_with(col + 1, Vec::new);
                }
                unsafe {
                    str_pools
                        .get_unchecked_mut(col)
                        .push(py_from_borrowed_ptr(py, ptr));
                }
                Ok((ptr, true))
            }
            Kind::StoreEscapedStr => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                let bytes = unsafe { block.escaped.get_unchecked(off..off + len) };
                let ptr = if ASCII {
                    unsafe { new_compact_ascii_str(py, bytes)? }
                } else {
                    unsafe { new_field_str(py, bytes, false)? }
                };
                if str_pools.len() <= col {
                    str_pools.resize_with(col + 1, Vec::new);
                }
                unsafe {
                    str_pools
                        .get_unchecked_mut(col)
                        .push(py_from_borrowed_ptr(py, ptr));
                }
                Ok((ptr, true))
            }
            Kind::Source => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok((numbers.empty_str.as_ref().unwrap().as_ptr(), false));
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { block.raw.get_unchecked(off..off + len) };
                if len == 1 && (ASCII || bytes[0] < 128) {
                    let ptr = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
                    if ptr.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok((ptr, true));
                }
                let ptr = if ASCII || is_range_ascii(&block.non_ascii_blocks, off, off + len) {
                    unsafe { new_compact_ascii_str(py, bytes)? }
                } else {
                    unsafe { new_field_str(py, bytes, false)? }
                };
                Ok((ptr, true))
            }
            Kind::Escaped => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok((numbers.empty_str.as_ref().unwrap().as_ptr(), false));
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { block.escaped.get_unchecked(off..off + len) };
                if len == 1 && (ASCII || bytes[0] < 128) {
                    let ptr = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
                    if ptr.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok((ptr, true));
                }
                let ptr = if ASCII {
                    unsafe { new_compact_ascii_str(py, bytes)? }
                } else {
                    unsafe { new_field_str(py, bytes, false)? }
                };
                Ok((ptr, true))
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
            Kind::BigInt => Ok((unsafe { new_py_bigint(py, block.bytes(kind, word))? }, true)),
            Kind::PreUcs1 => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                let obj = unsafe {
                    let o = ffi::PyUnicode_New(len as ffi::Py_ssize_t, 255);
                    if o.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    std::ptr::copy_nonoverlapping(
                        block.pre_u8.as_ptr().add(off),
                        ffi::PyUnicode_1BYTE_DATA(o),
                        len,
                    );
                    o
                };
                Ok((obj, true))
            }
            Kind::PreUcs2 => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                let obj = unsafe {
                    let o = ffi::PyUnicode_New(len as ffi::Py_ssize_t, 0xFFFF);
                    if o.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    std::ptr::copy_nonoverlapping(
                        block.pre_u16.as_ptr().add(off),
                        ffi::PyUnicode_2BYTE_DATA(o),
                        len,
                    );
                    o
                };
                Ok((obj, true))
            }
            Kind::PreUcs4 => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                let obj = unsafe {
                    let o = ffi::PyUnicode_New(len as ffi::Py_ssize_t, 0x10_FFFF);
                    if o.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    std::ptr::copy_nonoverlapping(
                        block.pre_u32.as_ptr().add(off),
                        ffi::PyUnicode_4BYTE_DATA(o),
                        len,
                    );
                    o
                };
                Ok((obj, true))
            }
        }
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    fn box_field_owned<const ASCII: bool>(
        py: Python<'_>,
        block: &OwnedBlock,
        col: usize,
        kind: Kind,
        word: u64,
        numbers: &mut BoxedNumbers,
        str_pools: &mut Vec<Vec<Py<PyAny>>>,
    ) -> PyResult<*mut ffi::PyObject> {
        match kind {
            Kind::ReuseStr => Ok(unsafe {
                str_pools
                    .get_unchecked(col)
                    .get_unchecked(word as usize)
                    .clone_ref(py)
                    .into_ptr()
            }),
            Kind::StoreStr => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                let bytes = unsafe { block.raw.get_unchecked(off..off + len) };
                let ptr = if ASCII || is_range_ascii(&block.non_ascii_blocks, off, off + len) {
                    unsafe { new_compact_ascii_str(py, bytes)? }
                } else {
                    unsafe { new_field_str(py, bytes, false)? }
                };
                if str_pools.len() <= col {
                    str_pools.resize_with(col + 1, Vec::new);
                }
                unsafe {
                    str_pools
                        .get_unchecked_mut(col)
                        .push(py_from_borrowed_ptr(py, ptr));
                }
                Ok(ptr)
            }
            Kind::StoreEscapedStr => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                let bytes = unsafe { block.escaped.get_unchecked(off..off + len) };
                let ptr = if ASCII {
                    unsafe { new_compact_ascii_str(py, bytes)? }
                } else {
                    unsafe { new_field_str(py, bytes, false)? }
                };
                if str_pools.len() <= col {
                    str_pools.resize_with(col + 1, Vec::new);
                }
                unsafe {
                    str_pools
                        .get_unchecked_mut(col)
                        .push(py_from_borrowed_ptr(py, ptr));
                }
                Ok(ptr)
            }
            Kind::Source => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok(numbers.empty_str.as_ref().unwrap().clone_ref(py).into_ptr());
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { block.raw.get_unchecked(off..off + len) };
                if len == 1 && (ASCII || bytes[0] < 128) {
                    let ptr = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
                    if ptr.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok(ptr);
                }
                if ASCII || is_range_ascii(&block.non_ascii_blocks, off, off + len) {
                    unsafe { new_compact_ascii_str(py, bytes) }
                } else {
                    unsafe { new_field_str(py, bytes, false) }
                }
            }
            Kind::Escaped => {
                let len = word as u32 as usize;
                if len == 0 {
                    return Ok(numbers.empty_str.as_ref().unwrap().clone_ref(py).into_ptr());
                }
                let off = (word >> 32) as usize;
                let bytes = unsafe { block.escaped.get_unchecked(off..off + len) };
                if len == 1 && (ASCII || bytes[0] < 128) {
                    let ptr = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
                    if ptr.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok(ptr);
                }
                if ASCII {
                    unsafe { new_compact_ascii_str(py, bytes) }
                } else {
                    unsafe { new_field_str(py, bytes, false) }
                }
            }
            Kind::Null => Ok(py.None().into_ptr()),
            Kind::Int => {
                let idx = word.wrapping_add(5);
                if idx < numbers.small_ints.len() as u64 {
                    Ok(numbers.small_ints[idx as usize].clone_ref(py).into_ptr())
                } else {
                    unsafe { new_py_i64(py, word as i64) }
                }
            }
            Kind::Float => unsafe { new_py_f64(py, f64::from_bits(word)) },
            Kind::StoreFloat => {
                if numbers.floats.is_empty() {
                    numbers.floats.resize_with(FLOAT_SLOTS, || None);
                }
                let value = unsafe { new_py_f64(py, f64::from_bits(word))? };
                numbers.floats[crate::core::float_slot::<FLOAT_SLOTS>(word)] =
                    Some(unsafe { py_from_borrowed_ptr(py, value) });
                Ok(value)
            }
            Kind::ReuseFloat => Ok(numbers.floats[word as usize]
                .as_ref()
                .expect("producer populated the slot in a preceding field")
                .clone_ref(py)
                .into_ptr()),
            Kind::Bool => Ok(unsafe { new_py_bool(word != 0) }),
            Kind::BigInt => unsafe { new_py_bigint(py, block.bytes(kind, word)) },
            Kind::PreUcs1 => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                unsafe {
                    let o = ffi::PyUnicode_New(len as ffi::Py_ssize_t, 255);
                    if o.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    std::ptr::copy_nonoverlapping(
                        block.pre_u8.as_ptr().add(off),
                        ffi::PyUnicode_1BYTE_DATA(o),
                        len,
                    );
                    Ok(o)
                }
            }
            Kind::PreUcs2 => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                unsafe {
                    let o = ffi::PyUnicode_New(len as ffi::Py_ssize_t, 0xFFFF);
                    if o.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    std::ptr::copy_nonoverlapping(
                        block.pre_u16.as_ptr().add(off),
                        ffi::PyUnicode_2BYTE_DATA(o),
                        len,
                    );
                    Ok(o)
                }
            }
            Kind::PreUcs4 => {
                let len = word as u32 as usize;
                let off = (word >> 32) as usize;
                unsafe {
                    let o = ffi::PyUnicode_New(len as ffi::Py_ssize_t, 0x10_FFFF);
                    if o.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    std::ptr::copy_nonoverlapping(
                        block.pre_u32.as_ptr().add(off),
                        ffi::PyUnicode_4BYTE_DATA(o),
                        len,
                    );
                    Ok(o)
                }
            }
        }
    }

    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn box_frozendict_row<const ASCII: bool>(
        &mut self,
        py: Python<'_>,
        start: usize,
        end: usize,
        fd: &FrozenDictFactory,
        header_keys: &[Py<PyAny>],
        header_hashes: &[ffi::Py_hash_t],
        dict_template: Option<&Py<PyAny>>,
    ) -> PyResult<*mut ffi::PyObject> {
        let block = self.current.as_ref().unwrap();
        let kinds = &block.kinds[start..end];
        let values = &block.values[start..end];
        let width = (end - start).min(header_keys.len());
        let ncols = header_keys.len();

        let numbers = &mut self.numbers;
        let str_pools = &mut self.str_pools;

        let scratch_ptr = if let Some(ref sd) = self.scratch_dict {
            sd.as_ptr()
        } else {
            let template = dict_template.expect("header mode has dict_template");
            let copied = unsafe { ffi::PyDict_Copy(template.as_ptr()) };
            if copied.is_null() {
                return Err(PyErr::fetch(py));
            }
            let obj = unsafe { py_from_owned_ptr(py, copied) };
            let ptr = obj.as_ptr();
            self.scratch_dense_verified = dense::supported(py)
                && ncols > 0
                && unsafe { dense::entries_mut(ptr, ncols) }.is_some_and(|entries| {
                    entries
                        .iter()
                        .zip(header_keys)
                        .all(|(e, k)| e.key == k.as_ptr())
                });
            self.scratch_dict = Some(obj);
            ptr
        };

        if self.scratch_dense_verified
            && let Some(entries) = unsafe { dense::entries_mut(scratch_ptr, ncols) }
        {
            let entries_ptr = entries.as_mut_ptr();
            for col in 0..width {
                let (val, owned) = Self::box_field_dict::<ASCII>(
                    py,
                    block,
                    col,
                    kinds[col],
                    values[col],
                    numbers,
                    str_pools,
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
            if width < ncols {
                let none_ptr = unsafe { ffi::Py_None() };
                for col in width..ncols {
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
            return unsafe { fd.freeze_borrowed(py, scratch_ptr) };
        }

        for col in 0..width {
            let (val, owned) = Self::box_field_dict::<ASCII>(
                py,
                block,
                col,
                kinds[col],
                values[col],
                numbers,
                str_pools,
            )?;
            let rc = unsafe {
                dict_set_item_known_hash(
                    scratch_ptr,
                    header_keys[col].as_ptr(),
                    val,
                    header_hashes[col],
                )
            };
            if owned {
                unsafe { ffi::Py_DECREF(val) };
            }
            if rc < 0 {
                return Err(PyErr::fetch(py));
            }
        }
        for col in width..ncols {
            if unsafe {
                dict_set_item_known_hash(
                    scratch_ptr,
                    header_keys[col].as_ptr(),
                    ffi::Py_None(),
                    header_hashes[col],
                )
            } < 0
            {
                return Err(PyErr::fetch(py));
            }
        }
        unsafe { fd.freeze_borrowed(py, scratch_ptr) }
    }

    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn box_dict_row<const ASCII: bool>(
        &mut self,
        py: Python<'_>,
        start: usize,
        end: usize,
        header_keys: &[Py<PyAny>],
        header_hashes: &[ffi::Py_hash_t],
        dict_template: Option<&Py<PyAny>>,
    ) -> PyResult<*mut ffi::PyObject> {
        let block = self.current.as_ref().unwrap();
        let kinds = &block.kinds[start..end];
        let values = &block.values[start..end];
        let width = (end - start).min(header_keys.len());
        let ncols = header_keys.len();

        let numbers = &mut self.numbers;
        let str_pools = &mut self.str_pools;

        let template = dict_template.expect("header mode has dict_template");
        let d = unsafe { ffi::PyDict_Copy(template.as_ptr()) };
        if d.is_null() {
            return Err(PyErr::fetch(py));
        }
        let row = unsafe { Bound::<PyAny>::from_owned_ptr(py, d) };
        let verified = match self.dict_dense_verified {
            Some(v) => v,
            None => {
                let v = dense::supported(py)
                    && ncols > 0
                    && unsafe { dense::entries_mut(d, ncols) }.is_some_and(|entries| {
                        entries
                            .iter()
                            .zip(header_keys)
                            .all(|(e, k)| e.key == k.as_ptr())
                    });
                self.dict_dense_verified = Some(v);
                v
            }
        };
        if verified && let Some(entries) = unsafe { dense::entries_mut(d, ncols) } {
            let entries_ptr = entries.as_mut_ptr();
            for col in 0..width {
                let (val, owned) = Self::box_field_dict::<ASCII>(
                    py,
                    block,
                    col,
                    kinds[col],
                    values[col],
                    numbers,
                    str_pools,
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
            return Ok(row.into_ptr());
        }
        for col in 0..width {
            let (val, owned) = Self::box_field_dict::<ASCII>(
                py,
                block,
                col,
                kinds[col],
                values[col],
                numbers,
                str_pools,
            )?;
            let rc = unsafe {
                dict_set_item_known_hash(d, header_keys[col].as_ptr(), val, header_hashes[col])
            };
            if owned {
                unsafe { ffi::Py_DECREF(val) };
            }
            if rc < 0 {
                return Err(PyErr::fetch(py));
            }
        }
        for col in width..ncols {
            if unsafe {
                dict_set_item_known_hash(
                    d,
                    header_keys[col].as_ptr(),
                    ffi::Py_None(),
                    header_hashes[col],
                )
            } < 0
            {
                return Err(PyErr::fetch(py));
            }
        }
        Ok(row.into_ptr())
    }

    #[inline(never)]
    fn box_tuple_row<const ASCII: bool>(
        &mut self,
        py: Python<'_>,
        start: usize,
        end: usize,
    ) -> PyResult<*mut ffi::PyObject> {
        let block = self.current.as_ref().unwrap();
        let kinds = &block.kinds[start..end];
        let values = &block.values[start..end];
        let width = end - start;

        let numbers = &mut self.numbers;
        let str_pools = &mut self.str_pools;

        let tuple = unsafe { ffi::PyTuple_New(width as ffi::Py_ssize_t) };
        if tuple.is_null() {
            return Err(PyErr::fetch(py));
        }
        let row = unsafe { Bound::<PyAny>::from_owned_ptr(py, tuple) };
        for col in 0..width {
            let val = Self::box_field_owned::<ASCII>(
                py,
                block,
                col,
                kinds[col],
                values[col],
                numbers,
                str_pools,
            )?;
            unsafe { ffi::PyTuple_SET_ITEM(tuple, col as ffi::Py_ssize_t, val) };
        }
        Ok(row.into_ptr())
    }

    #[inline(never)]
    fn box_list_row<const ASCII: bool>(
        &mut self,
        py: Python<'_>,
        start: usize,
        end: usize,
    ) -> PyResult<*mut ffi::PyObject> {
        let block = self.current.as_ref().unwrap();
        let kinds = &block.kinds[start..end];
        let values = &block.values[start..end];
        let width = end - start;

        let numbers = &mut self.numbers;
        let str_pools = &mut self.str_pools;

        let list = unsafe { ffi::PyList_New(width as ffi::Py_ssize_t) };
        if list.is_null() {
            return Err(PyErr::fetch(py));
        }
        let row = unsafe { Bound::<PyAny>::from_owned_ptr(py, list) };
        for col in 0..width {
            let val = Self::box_field_owned::<ASCII>(
                py,
                block,
                col,
                kinds[col],
                values[col],
                numbers,
                str_pools,
            )?;
            unsafe { ffi::PyList_SET_ITEM(list, col as ffi::Py_ssize_t, val) };
        }
        Ok(row.into_ptr())
    }

    #[cold]
    fn extract_header(&self, start: usize, end: usize) -> Vec<Vec<u8>> {
        let block = self.current.as_ref().unwrap();
        (start..end)
            .map(|i| block.bytes(block.kinds[i], block.values[i]).to_vec())
            .collect()
    }

    #[inline(always)]
    pub(crate) fn has_buffered_row(&self) -> bool {
        if let Some(ref block) = self.current {
            self.row_idx < block.row_ends.len()
        } else {
            false
        }
    }

    /// Extract header row if `has_header && need_header` and a row is buffered.
    #[cold]
    pub(crate) fn try_take_header(&mut self) -> Option<Vec<Vec<u8>>> {
        let block = self.current.as_ref()?;
        if self.row_idx >= block.row_ends.len() {
            return None;
        }
        let start = self.field_start;
        let end = block.row_ends[self.row_idx] as usize;
        self.row_idx += 1;
        self.field_start = end;
        Some(self.extract_header(start, end))
    }

    /// Box one row from the current block, returning `None` if a new block is needed.
    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn next_row_ptr(
        &mut self,
        py: Python<'_>,
        has_header: bool,
        frozen: bool,
        frozen_dict: Option<&FrozenDictFactory>,
        header_keys: &[Py<PyAny>],
        header_hashes: &[ffi::Py_hash_t],
        dict_template: Option<&Py<PyAny>>,
    ) -> PyResult<*mut ffi::PyObject> {
        let Some(ref block) = self.current else {
            return Ok(std::ptr::null_mut());
        };
        if self.row_idx >= block.row_ends.len() {
            return Ok(std::ptr::null_mut());
        }

        let start = self.field_start;
        let end = block.row_ends[self.row_idx] as usize;
        let is_ascii = block.is_ascii;
        self.row_idx += 1;
        self.field_start = end;

        if has_header {
            if let Some(fd) = frozen_dict {
                if is_ascii {
                    self.box_frozendict_row::<true>(
                        py,
                        start,
                        end,
                        fd,
                        header_keys,
                        header_hashes,
                        dict_template,
                    )
                } else {
                    self.box_frozendict_row::<false>(
                        py,
                        start,
                        end,
                        fd,
                        header_keys,
                        header_hashes,
                        dict_template,
                    )
                }
            } else if is_ascii {
                self.box_dict_row::<true>(py, start, end, header_keys, header_hashes, dict_template)
            } else {
                self.box_dict_row::<false>(
                    py,
                    start,
                    end,
                    header_keys,
                    header_hashes,
                    dict_template,
                )
            }
        } else if frozen {
            if is_ascii {
                self.box_tuple_row::<true>(py, start, end)
            } else {
                self.box_tuple_row::<false>(py, start, end)
            }
        } else if is_ascii {
            self.box_list_row::<true>(py, start, end)
        } else {
            self.box_list_row::<false>(py, start, end)
        }
    }
}

impl Drop for BlockStreamConsumer {
    fn drop(&mut self) {
        self.close();
    }
}

/// Stream a large `File` (`>= 2 MB`) through `BlockStreamConsumer` and materialize all rows
/// directly into a `PyList`, avoiding holding the entire raw file buffer in RAM while using
/// parallel multi-worker scanning and producer-side string/float deduplication.
#[allow(clippy::too_many_arguments)]
pub(super) fn parse_file_to_list(
    py: Python<'_>,
    file: File,
    file_len: usize,
    delimiter: Option<&str>,
    newline: Option<&str>,
    header_mode: HeaderMode,
    cast_auto: bool,
    skip: usize,
    frozen: bool,
) -> PyResult<Py<PyAny>> {
    let has_header = header_mode.has_header();
    let mut need_header = matches!(header_mode, HeaderMode::Auto);
    let frozen_dict = FrozenDictFactory::resolve(py, frozen && has_header)?;

    let mut header_keys: Vec<Py<PyAny>> = Vec::new();
    let mut header_hashes: Vec<ffi::Py_hash_t> = Vec::new();
    let mut dict_template: Option<Py<PyAny>> = None;

    let init_headers = |py: Python<'_>,
                        hdrs: &[Vec<u8>],
                        keys: &mut Vec<Py<PyAny>>,
                        hashes: &mut Vec<ffi::Py_hash_t>,
                        template: &mut Option<Py<PyAny>>|
     -> PyResult<()> {
        keys.reserve(hdrs.len());
        hashes.reserve(hdrs.len());
        for name in hdrs {
            let ptr = unsafe { new_py_str_hashed(py, name)? };
            hashes.push(unsafe { ffi::PyObject_Hash(ptr) });
            keys.push(unsafe { py_from_owned_ptr(py, ptr) });
        }
        *template = Some(unsafe { new_row_template(py, keys.iter().map(Py::as_ptr))? });
        Ok(())
    };

    if let HeaderMode::Explicit(ref hdrs) = header_mode {
        init_headers(
            py,
            hdrs,
            &mut header_keys,
            &mut header_hashes,
            &mut dict_template,
        )?;
    }

    let cfg = ProducerConfig {
        delimiter: delimiter
            .filter(|s| !s.is_empty())
            .map(|s| s.as_bytes().to_vec()),
        newline: newline
            .filter(|s| !s.is_empty())
            .map(|s| s.as_bytes().to_vec()),
        skip,
        strip_bom: true,
        need_header,
        header_width: (!need_header && has_header).then_some(header_keys.len()),
        cast_auto,
        requested_columns: None,
        explicit_headers: None,
    };

    let mut consumer = BlockStreamConsumer::spawn(py, BlockStreamSource::File(file), cfg)?;
    let mut rows = OwnedPyVec::with_capacity((file_len / 64).clamp(16, 262_144));

    loop {
        let got_block = match consumer.try_pull_block() {
            Ok(b) => b,
            Err(Some(err)) => return Err(err),
            Err(None) => consumer.wait_pull_block(py)?,
        };
        if !got_block {
            break;
        }
        if has_header
            && need_header
            && let Some(hdrs) = consumer.try_take_header()
        {
            init_headers(
                py,
                &hdrs,
                &mut header_keys,
                &mut header_hashes,
                &mut dict_template,
            )?;
            need_header = false;
        }
        loop {
            let ptr = consumer.next_row_ptr(
                py,
                has_header,
                frozen,
                frozen_dict.as_ref(),
                &header_keys,
                &header_hashes,
                dict_template.as_ref(),
            )?;
            if ptr.is_null() {
                break;
            }
            rows.push(ptr);
        }
    }

    consumer.close();
    unsafe { rows.drain_to_py_list(py) }
}
