use std::fs::File;
use std::io::{self, Read};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};

use super::row_blocks::{Block, BoxedNumbers, FLOAT_SLOTS, Kind, RepeatedFloats, Schema};
use super::{
    FrozenDictFactory, new_py_bigint, new_py_bool, new_py_f64, new_py_i64, py_from_borrowed_ptr,
};
use crate::core::detect::{detect_delimiter, detect_newline, is_blank_ws};
use crate::core::scanner::ScanConfig;
use crate::core::skip::skip_rows;
use crate::py_util::{new_compact_ascii_str, new_field_str, py_from_owned_ptr};

const PRODUCER_BLOCK_SIZE: usize = 512 * 1024;
const STREAM_DETECT_MIN_BYTES: usize = 4096;
const CHANNEL_CAPACITY: usize = 3;
const CACHE_SLOTS: usize = 4096;
const CACHE_PROBE_ROWS: u16 = 1024;

#[derive(Default)]
struct CacheSlot {
    off: u32,
    len: u16,
    tag: u16,
    value: Option<Py<PyAny>>,
}

/// Insert-only, 2-way cache-line-aligned flat-arena per-column string cache.
/// Never overwrites or frees on miss (zero miss churn), and drops its table after
/// `CACHE_PROBE_ROWS` if the column's hit rate is below ~9%.
struct ArenaStringCache {
    slots: Vec<CacheSlot>,
    arena: Vec<u8>,
    seen: u16,
    hits: u16,
    disabled: bool,
}

impl ArenaStringCache {
    fn probing() -> Self {
        Self {
            slots: Vec::new(),
            arena: Vec::new(),
            seen: 0,
            hits: 0,
            disabled: false,
        }
    }

    #[inline(always)]
    fn hash_key(bytes: &[u8]) -> u64 {
        let len = bytes.len();
        let ptr = bytes.as_ptr();
        let mut h = (len as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        if len >= 8 {
            let head = unsafe { ptr.cast::<u64>().read_unaligned() };
            let tail = unsafe { ptr.add(len - 8).cast::<u64>().read_unaligned() };
            h ^= head ^ tail.rotate_left(23);
        } else if len >= 4 {
            let head = unsafe { ptr.cast::<u32>().read_unaligned() } as u64;
            let tail = unsafe { ptr.add(len - 4).cast::<u32>().read_unaligned() } as u64;
            h ^= head ^ (tail << 32);
        } else {
            h ^= unsafe { (*ptr as u64) | ((*ptr.add(len - 1) as u64) << 8) };
        }
        h.wrapping_mul(0xbf58_476d_1ce4_e5b9)
    }

    /// Returns `(ptr, owned, just_disabled)`.
    #[inline(always)]
    fn decode_maybe_borrowed<const ASCII: bool>(
        &mut self,
        py: Python<'_>,
        bytes: &[u8],
    ) -> PyResult<(*mut ffi::PyObject, bool, bool)> {
        let len = bytes.len();
        if self.disabled || !(2..=256).contains(&len) {
            let ptr = if ASCII {
                unsafe { new_compact_ascii_str(py, bytes)? }
            } else {
                unsafe { new_field_str(py, bytes, false)? }
            };
            return Ok((ptr, true, self.disabled));
        }
        if self.slots.is_empty() {
            self.slots.resize_with(CACHE_SLOTS, CacheSlot::default);
            self.arena.reserve(16_384);
        }
        // 2-way probe within the same 32-byte half-cache-line (2 x 16B slots).
        let hash = Self::hash_key(bytes);
        let base = ((hash >> 52) as usize) & (CACHE_SLOTS - 2);
        let tag = (hash >> 36) as u16;
        let len16 = len as u16;
        let mut empty_idx: Option<usize> = None;
        for idx in [base, base + 1] {
            let slot = unsafe { self.slots.get_unchecked(idx) };
            if let Some(ref cached) = slot.value {
                if slot.len == len16 && slot.tag == tag {
                    let off = slot.off as usize;
                    if unsafe { self.arena.get_unchecked(off..off + len) } == bytes {
                        if self.seen < CACHE_PROBE_ROWS {
                            self.seen += 1;
                            self.hits += 1;
                        }
                        return Ok((cached.as_ptr(), false, false));
                    }
                }
            } else if empty_idx.is_none() {
                empty_idx = Some(idx);
            }
        }

        let value = if ASCII {
            unsafe { new_compact_ascii_str(py, bytes)? }
        } else {
            unsafe { new_field_str(py, bytes, false)? }
        };
        if self.seen < CACHE_PROBE_ROWS {
            self.seen += 1;
            if self.seen == CACHE_PROBE_ROWS && self.hits < 96 {
                self.disabled = true;
                self.slots = Vec::new();
                self.arena = Vec::new();
                return Ok((value, true, true));
            }
        }
        if let Some(idx) = empty_idx
            && self.arena.len() + len <= u32::MAX as usize
        {
            let slot = unsafe { self.slots.get_unchecked_mut(idx) };
            slot.off = self.arena.len() as u32;
            slot.len = len16;
            slot.tag = tag;
            self.arena.extend_from_slice(bytes);
            slot.value = Some(unsafe { py_from_borrowed_ptr(py, value) });
        }
        Ok((value, true, false))
    }

    #[inline(always)]
    fn decode<const ASCII: bool>(
        &mut self,
        py: Python<'_>,
        bytes: &[u8],
    ) -> PyResult<(*mut ffi::PyObject, bool)> {
        let (ptr, owned, just_disabled) = self.decode_maybe_borrowed::<ASCII>(py, bytes)?;
        if !owned {
            unsafe { ffi::Py_INCREF(ptr) };
        }
        Ok((ptr, just_disabled))
    }
}

pub(crate) struct OwnedBlock {
    raw: Vec<u8>,
    is_ascii: bool,
    row_ends: Vec<u32>,
    kinds: Vec<Kind>,
    values: Vec<u64>,
    escaped: Vec<u8>,
}

impl OwnedBlock {
    fn new() -> Self {
        Self {
            raw: Vec::with_capacity(PRODUCER_BLOCK_SIZE + 4096),
            is_ascii: true,
            row_ends: Vec::with_capacity(4096),
            kinds: Vec::with_capacity(PRODUCER_BLOCK_SIZE / 12),
            values: Vec::with_capacity(PRODUCER_BLOCK_SIZE / 12),
            escaped: Vec::new(),
        }
    }

    fn clear_for_reuse(&mut self) {
        self.raw.clear();
        self.row_ends.clear();
        self.kinds.clear();
        self.values.clear();
        self.escaped.clear();
    }

    #[inline(always)]
    fn bytes(&self, kind: Kind, word: u64) -> &[u8] {
        let source = if matches!(kind, Kind::Escaped) {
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

    let mut read_more = |buf: &mut Vec<u8>, eof: &mut bool, target: usize| -> io::Result<()> {
        if *eof {
            return Ok(());
        }
        let n = source.read_into(buf, target)?;
        if n == 0 {
            *eof = true;
        }
        Ok(())
    };

    // Strip BOM if enabled.
    if !bom_checked {
        while carry.len() < 3 && !eof {
            if let Err(e) = read_more(&mut carry, &mut eof, PRODUCER_BLOCK_SIZE) {
                let _ = tx.send(Err(e));
                return;
            }
        }
        if carry.starts_with(&[0xEF, 0xBB, 0xBF]) {
            carry.drain(..3);
        }
    }

    // Consume `skip` rows if requested.
    while skip_remaining > 0 {
        if carry.is_empty() {
            if eof {
                return;
            }
            if let Err(e) = read_more(&mut carry, &mut eof, PRODUCER_BLOCK_SIZE) {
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
    while !eof
        && ((delim_opt.is_none() || nl_opt.is_none()) && carry.len() < STREAM_DETECT_MIN_BYTES
            || (!seen_content && is_blank_ws(&carry)))
    {
        if let Err(e) = read_more(&mut carry, &mut eof, PRODUCER_BLOCK_SIZE) {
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

    let mut schema = Schema {
        header: cfg.need_header,
        width: cfg.header_width,
        cast: cfg.cast_auto,
    };
    let mut float_pool: Option<RepeatedFloats> = None;

    // 2. Main streaming loop: read -> scan into OwnedBlock -> send.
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
            if let Err(e) = read_more(&mut block.raw, &mut eof, to_read) {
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
                // Single record longer than current buffer; keep accumulating.
                std::mem::swap(&mut carry, &mut block.raw);
                if let Err(e) = read_more(&mut carry, &mut eof, PRODUCER_BLOCK_SIZE) {
                    let _ = tx.send(Err(e));
                    return;
                }
                continue;
            };
            (pos + 1, false)
        };

        let row_ends = std::mem::take(&mut block.row_ends);
        let kinds = std::mem::take(&mut block.kinds);
        let values = std::mem::take(&mut block.values);
        let escaped = std::mem::take(&mut block.escaped);

        let mut scanned = Block::<false>::scan_reusing(
            &block.raw[..cut],
            scan_cfg,
            schema,
            final_block,
            row_ends,
            kinds,
            values,
            escaped,
        );
        let used = scanned.complete_bytes;

        if used == 0 && !final_block {
            // Unclosed quote spanning the entire chunk; accumulate more bytes.
            block.row_ends = scanned.row_ends;
            block.kinds = scanned.kinds;
            block.values = scanned.values;
            block.escaped = scanned.escaped;
            std::mem::swap(&mut carry, &mut block.raw);
            if let Err(e) = read_more(&mut carry, &mut eof, PRODUCER_BLOCK_SIZE) {
                let _ = tx.send(Err(e));
                return;
            }
            continue;
        }

        if !scanned.row_ends.is_empty() {
            let floats =
                float_pool.get_or_insert_with(|| RepeatedFloats::sample(&scanned, usize::MAX));
            floats.mark_repeats(&mut scanned);
        }
        schema = scanned.schema;

        block.row_ends = scanned.row_ends;
        block.kinds = scanned.kinds;
        block.values = scanned.values;
        block.escaped = scanned.escaped;
        block.is_ascii = block.raw[..used].is_ascii();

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
}

pub(crate) enum NextRowStatus {
    Row(Py<PyAny>),
    Header(Vec<Vec<u8>>),
    NeedBlock,
}

pub(crate) struct BlockStreamConsumer {
    rx: Option<mpsc::Receiver<io::Result<OwnedBlock>>>,
    recycle_tx: Option<mpsc::Sender<OwnedBlock>>,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
    current: Option<OwnedBlock>,
    row_idx: usize,
    field_start: usize,
    string_columns: Vec<ArenaStringCache>,
    active_cache_mask: u128,
    numbers: BoxedNumbers,
    scratch_dict: Option<Py<PyAny>>,
}

impl BlockStreamConsumer {
    pub(crate) fn spawn(
        py: Python<'_>,
        source: BlockStreamSource,
        cfg: ProducerConfig,
    ) -> PyResult<Self> {
        let mut numbers = BoxedNumbers::default();
        if cfg.cast_auto {
            numbers.small_ints.reserve(262);
            for value in -5..=256 {
                numbers
                    .small_ints
                    .push(unsafe { py_from_owned_ptr(py, new_py_i64(py, value)?) });
            }
        }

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
            string_columns: Vec::new(),
            active_cache_mask: 0,
            numbers,
            scratch_dict: None,
        })
    }

    pub(crate) fn close(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.rx = None;
        self.recycle_tx = None;
        self.current = None;
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
        self.string_columns.clear();
        self.active_cache_mask = 0;
        self.numbers.small_ints.clear();
        self.numbers.floats.clear();
        self.scratch_dict = None;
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

    /// Returns `(ptr, owned)` so `PyDict_SetItem` can pass borrowed cached pointers directly
    /// without an extra `Py_INCREF` + `Py_DECREF` pair.
    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    fn box_field_dict<const ASCII: bool>(
        py: Python<'_>,
        block: &OwnedBlock,
        col: usize,
        kind: Kind,
        word: u64,
        numbers: &mut BoxedNumbers,
        string_columns: &mut [ArenaStringCache],
        active_cache_mask: &mut u128,
    ) -> PyResult<(*mut ffi::PyObject, bool)> {
        match kind {
            Kind::Source => {
                let off = (word >> 32) as usize;
                let len = word as u32 as usize;
                let bytes = unsafe { block.raw.get_unchecked(off..off + len) };
                if col < 128 && (*active_cache_mask & (1u128 << col)) != 0 {
                    let (ptr, owned, disabled) = unsafe {
                        string_columns
                            .get_unchecked_mut(col)
                            .decode_maybe_borrowed::<ASCII>(py, bytes)?
                    };
                    if disabled {
                        *active_cache_mask &= !(1u128 << col);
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
            Kind::Escaped => {
                let off = (word >> 32) as usize;
                let len = word as u32 as usize;
                let bytes = unsafe { block.escaped.get_unchecked(off..off + len) };
                if col < 128 && (*active_cache_mask & (1u128 << col)) != 0 {
                    let (ptr, owned, disabled) = unsafe {
                        string_columns
                            .get_unchecked_mut(col)
                            .decode_maybe_borrowed::<ASCII>(py, bytes)?
                    };
                    if disabled {
                        *active_cache_mask &= !(1u128 << col);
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
        string_columns: &mut [ArenaStringCache],
        active_cache_mask: &mut u128,
    ) -> PyResult<*mut ffi::PyObject> {
        match kind {
            Kind::Source => {
                let off = (word >> 32) as usize;
                let len = word as u32 as usize;
                let bytes = unsafe { block.raw.get_unchecked(off..off + len) };
                if col < 128 && (*active_cache_mask & (1u128 << col)) != 0 {
                    let (ptr, disabled) = unsafe {
                        string_columns
                            .get_unchecked_mut(col)
                            .decode::<ASCII>(py, bytes)?
                    };
                    if disabled {
                        *active_cache_mask &= !(1u128 << col);
                    }
                    Ok(ptr)
                } else if ASCII {
                    unsafe { new_compact_ascii_str(py, bytes) }
                } else {
                    unsafe { new_field_str(py, bytes, false) }
                }
            }
            Kind::Escaped => {
                let off = (word >> 32) as usize;
                let len = word as u32 as usize;
                let bytes = unsafe { block.escaped.get_unchecked(off..off + len) };
                if col < 128 && (*active_cache_mask & (1u128 << col)) != 0 {
                    let (ptr, disabled) = unsafe {
                        string_columns
                            .get_unchecked_mut(col)
                            .decode::<ASCII>(py, bytes)?
                    };
                    if disabled {
                        *active_cache_mask &= !(1u128 << col);
                    }
                    Ok(ptr)
                } else if ASCII {
                    unsafe { new_compact_ascii_str(py, bytes) }
                } else {
                    unsafe { new_field_str(py, bytes, false) }
                }
            }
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
        }
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    fn box_row<const ASCII: bool>(
        &mut self,
        py: Python<'_>,
        start: usize,
        end: usize,
        has_header: bool,
        frozen: bool,
        frozen_dict: Option<&FrozenDictFactory>,
        header_keys: &[Py<PyAny>],
        dict_template: Option<&Py<PyAny>>,
    ) -> PyResult<*mut ffi::PyObject> {
        let block = self.current.as_ref().unwrap();
        let kinds = &block.kinds[start..end];
        let values = &block.values[start..end];
        let width = end - start;

        let numbers = &mut self.numbers;
        let string_columns = &mut self.string_columns;
        let active_mask = &mut self.active_cache_mask;

        if has_header {
            if let Some(fd) = frozen_dict {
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
                    self.scratch_dict = Some(obj);
                    ptr
                };

                for col in 0..width {
                    let (val, owned) = Self::box_field_dict::<ASCII>(
                        py,
                        block,
                        col,
                        kinds[col],
                        values[col],
                        numbers,
                        string_columns,
                        active_mask,
                    )?;
                    let rc =
                        unsafe { ffi::PyDict_SetItem(scratch_ptr, header_keys[col].as_ptr(), val) };
                    if owned {
                        unsafe { ffi::Py_DECREF(val) };
                    }
                    if rc < 0 {
                        return Err(PyErr::fetch(py));
                    }
                }
                for key in &header_keys[width..] {
                    if unsafe { ffi::PyDict_SetItem(scratch_ptr, key.as_ptr(), ffi::Py_None()) } < 0
                    {
                        return Err(PyErr::fetch(py));
                    }
                }
                unsafe { fd.freeze_borrowed(py, scratch_ptr) }
            } else {
                let template = dict_template.expect("header mode has dict_template");
                let d = unsafe { ffi::PyDict_Copy(template.as_ptr()) };
                if d.is_null() {
                    return Err(PyErr::fetch(py));
                }
                let row = unsafe { Bound::<PyAny>::from_owned_ptr(py, d) };
                for col in 0..width {
                    let (val, owned) = Self::box_field_dict::<ASCII>(
                        py,
                        block,
                        col,
                        kinds[col],
                        values[col],
                        numbers,
                        string_columns,
                        active_mask,
                    )?;
                    let rc = unsafe { ffi::PyDict_SetItem(d, header_keys[col].as_ptr(), val) };
                    if owned {
                        unsafe { ffi::Py_DECREF(val) };
                    }
                    if rc < 0 {
                        return Err(PyErr::fetch(py));
                    }
                }
                for key in &header_keys[width..] {
                    if unsafe { ffi::PyDict_SetItem(d, key.as_ptr(), ffi::Py_None()) } < 0 {
                        return Err(PyErr::fetch(py));
                    }
                }
                Ok(row.into_ptr())
            }
        } else if frozen {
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
                    string_columns,
                    active_mask,
                )?;
                unsafe { ffi::PyTuple_SET_ITEM(tuple, col as ffi::Py_ssize_t, val) };
            }
            Ok(row.into_ptr())
        } else {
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
                    string_columns,
                    active_mask,
                )?;
                unsafe { ffi::PyList_SET_ITEM(list, col as ffi::Py_ssize_t, val) };
            }
            Ok(row.into_ptr())
        }
    }

    /// Box one row from the current block, or return `Header` / `NeedBlock`.
    #[inline]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn next_row_buffered(
        &mut self,
        py: Python<'_>,
        has_header: bool,
        need_header: bool,
        frozen: bool,
        frozen_dict: Option<&FrozenDictFactory>,
        header_keys: &[Py<PyAny>],
        dict_template: Option<&Py<PyAny>>,
    ) -> PyResult<NextRowStatus> {
        let Some(ref block) = self.current else {
            return Ok(NextRowStatus::NeedBlock);
        };
        if self.row_idx >= block.row_ends.len() {
            return Ok(NextRowStatus::NeedBlock);
        }

        let start = self.field_start;
        let end = block.row_ends[self.row_idx] as usize;
        let width = end - start;
        let is_ascii = block.is_ascii;
        self.row_idx += 1;
        self.field_start = end;

        if has_header && need_header {
            let hdrs: Vec<Vec<u8>> = (start..end)
                .map(|i| block.bytes(block.kinds[i], block.values[i]).to_vec())
                .collect();
            return Ok(NextRowStatus::Header(hdrs));
        }

        if self.string_columns.is_empty() && width > 0 {
            let n = width.min(128);
            self.string_columns
                .resize_with(n, ArenaStringCache::probing);
            self.active_cache_mask = if n == 128 {
                u128::MAX
            } else {
                (1u128 << n) - 1
            };
        }

        let row_ptr = if is_ascii {
            self.box_row::<true>(
                py,
                start,
                end,
                has_header,
                frozen,
                frozen_dict,
                header_keys,
                dict_template,
            )?
        } else {
            self.box_row::<false>(
                py,
                start,
                end,
                has_header,
                frozen,
                frozen_dict,
                header_keys,
                dict_template,
            )?
        };

        Ok(NextRowStatus::Row(unsafe {
            py_from_owned_ptr(py, row_ptr)
        }))
    }
}

impl Drop for BlockStreamConsumer {
    fn drop(&mut self) {
        self.close();
    }
}
