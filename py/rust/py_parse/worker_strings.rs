use std::sync::Arc;

use super::StringColumn;
use crate::py_parse::{is_range_ascii, new_py_none, set_seq_item_unchecked};
use crate::py_util::{new_compact_ascii_str, new_field_str, new_py_str};
use pyo3::prelude::*;

/// A worker either encodes repeated values or borrows fields from its immutable input.
pub(super) enum WorkerStrings {
    Repeated(StringEncoder),
    Small(StringEncoder),
    Source(SourceFields),
}

impl WorkerStrings {
    pub(super) fn new(rows: usize, distinct: Option<usize>, partition: &SourcePartition) -> Self {
        match distinct {
            Some(n) if n <= 16 => Self::Small(StringEncoder::new(rows, n)),
            Some(n) => Self::Repeated(StringEncoder::new(rows, n)),
            None => Self::Source(SourceFields::new(rows, partition.clone())),
        }
    }

    pub(super) fn push(&mut self, bytes: &[u8]) -> bool {
        match self {
            Self::Repeated(s) => s.push::<false>(bytes),
            Self::Small(s) => s.push::<true>(bytes),
            Self::Source(s) => s.push(bytes),
        }
    }

    pub(super) fn push_none(&mut self) {
        match self {
            Self::Small(s) | Self::Repeated(s) => s.push_none(),
            Self::Source(s) => s.push_none(),
        }
    }

    pub(super) fn len(&self) -> usize {
        match self {
            Self::Small(s) | Self::Repeated(s) => s.codes.len(),
            Self::Source(s) => s.codes.len(),
        }
    }

    pub(super) fn fill(
        self,
        py: Python<'_>,
        seq: &Bound<'_, PyAny>,
        index: usize,
        source: &[u8],
        spills: &StringColumn,
        frozen: bool,
    ) -> PyResult<usize> {
        match self {
            Self::Small(s) | Self::Repeated(s) => s.fill(py, seq, index, spills, frozen),
            Self::Source(s) => s.fill(py, seq, index, source, spills, frozen),
        }
    }
}

#[derive(Clone)]
pub(super) struct SourcePartition {
    pub(super) address: usize,
    pub(super) offset: usize,
    pub(super) length: usize,
    pub(super) ascii: bool,
    pub(super) non_ascii_blocks: Option<Arc<[u64]>>,
}

pub(super) struct SourceFields {
    partition: SourcePartition,
    previous_end: usize,
    codes: Vec<u32>,
    wide: Vec<(usize, usize)>,
}

impl SourceFields {
    const DELTA_MASK: usize = 0x00ff_ffff;
    const WIDE: u32 = 0xff00_0000;
    const SPILL: u32 = 0xff00_0001;
    const MISSING: u32 = 0xff00_0002;

    fn new(rows: usize, partition: SourcePartition) -> Self {
        Self {
            partition,
            previous_end: 0,
            codes: Vec::with_capacity(rows),
            wide: Vec::new(),
        }
    }

    fn push(&mut self, field: &[u8]) -> bool {
        if field.is_empty() {
            self.codes.push(0);
            return true;
        }
        let start = (field.as_ptr() as usize).wrapping_sub(self.partition.address);
        let length = field.len();
        // Unescaped scratch buffers belong to another allocation. The scanner
        // emits direct fields in source order, so they always start at or after
        // the previous source end and lie entirely inside this partition.
        if start > self.partition.length || length > self.partition.length - start {
            self.codes.push(Self::SPILL);
            return false;
        }
        let delta = start.wrapping_sub(self.previous_end);
        self.previous_end = start + length;
        if length < 255 && delta <= Self::DELTA_MASK {
            self.codes.push((length as u32) << 24 | delta as u32);
        } else {
            self.codes.push(Self::WIDE);
            self.wide.push((start, length));
        }
        true
    }

    fn push_none(&mut self) {
        self.codes.push(Self::MISSING);
    }

    fn fill(
        self,
        py: Python<'_>,
        seq: &Bound<'_, PyAny>,
        mut index: usize,
        source: &[u8],
        spills: &StringColumn,
        frozen: bool,
    ) -> PyResult<usize> {
        let part = self.partition;
        let bytes = &source[part.offset..part.offset + part.length];
        let non_ascii = part.non_ascii_blocks.as_deref();
        let mut end = 0;
        let mut wide = self.wide.into_iter();
        let mut spills = spills.values();
        for code in self.codes {
            let obj = match code {
                Self::MISSING => new_py_none(py),
                Self::SPILL => unsafe {
                    new_field_str(py, spills.next().unwrap().unwrap(), part.ascii)?
                },
                _ => {
                    let (start, length) = if code == Self::WIDE {
                        wide.next().unwrap()
                    } else {
                        (
                            end + (code as usize & Self::DELTA_MASK),
                            (code >> 24) as usize,
                        )
                    };
                    end = start + length;
                    if part.ascii || non_ascii.is_some_and(|bits| is_range_ascii(bits, start, end))
                    {
                        unsafe { new_compact_ascii_str(py, &bytes[start..end])? }
                    } else {
                        unsafe { new_field_str(py, &bytes[start..end], false)? }
                    }
                }
            };
            unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
            index += 1;
        }
        Ok(index)
    }
}

// Zero is missing. SPILL consumes the next value from the ordinary byte arena.
// Other codes name dictionary entries in their first-observed order.
const SPILL: u16 = u16::MAX;

// Two overlapping loads and the length describe every byte of a short spelling.
// A slot collision falls through to the regular equality-checked dictionary.
#[derive(Default, Clone, Copy)]
struct ShortSpelling {
    head: u64,
    tail: u64,
    length: u16,
    code: u16,
}

#[inline]
fn short_words(bytes: &[u8]) -> (u64, u64) {
    let n = bytes.len();
    match n {
        8.. => (
            u64::from_le_bytes(bytes[..8].try_into().unwrap()),
            u64::from_le_bytes(bytes[n - 8..].try_into().unwrap()),
        ),
        4..=7 => (
            u64::from(u32::from_le_bytes(bytes[..4].try_into().unwrap())),
            u64::from(u32::from_le_bytes(bytes[n - 4..].try_into().unwrap())),
        ),
        1..=3 => (
            u64::from(bytes[0]) << 16 | u64::from(bytes[n / 2]) << 8 | u64::from(bytes[n - 1]),
            0,
        ),
        _ => (0, 0),
    }
}

pub(super) struct StringEncoder {
    codes: Vec<u16>,
    dictionary: std::collections::HashMap<Box<[u8]>, u16>,
    misses: u8,
    short: Vec<ShortSpelling>,
}

impl StringEncoder {
    fn new(rows: usize, distinct: usize) -> Self {
        Self {
            codes: Vec::with_capacity(rows),
            dictionary: std::collections::HashMap::with_capacity(distinct),
            misses: 0,
            short: if distinct <= 16 {
                vec![ShortSpelling::default(); (distinct * 16).clamp(64, 256).next_power_of_two()]
            } else {
                Vec::new()
            },
        }
    }

    // A false return tells the collector to append this cell to its spill arena.
    fn push<const SMALL: bool>(&mut self, bytes: &[u8]) -> bool {
        let mut code = SPILL;
        if self.misses < 64 && bytes.len() <= 256 {
            let probe = if SMALL && bytes.len() <= 16 {
                let (head, tail) = short_words(bytes);
                let hash = (head ^ tail.rotate_left(27)).wrapping_mul(0xa076_1d64_78bd_642f);
                let index = (hash >> 32) as usize & (self.short.len() - 1);
                let slot = self.short[index];
                if slot.code != 0
                    && slot.length == bytes.len() as u16
                    && slot.head == head
                    && slot.tail == tail
                {
                    self.misses = 0;
                    self.codes.push(slot.code);
                    return true;
                }
                Some((index, head, tail))
            } else {
                None
            };
            if let Some(&id) = self.dictionary.get(bytes) {
                self.misses = 0;
                code = id;
            } else if self.dictionary.len() < 2048 {
                code = self.dictionary.len() as u16 + 1;
                self.dictionary.insert(bytes.into(), code);
            } else {
                self.misses += 1;
            }
            if let Some((index, head, tail)) = probe
                && code != SPILL
            {
                self.short[index] = ShortSpelling {
                    head,
                    tail,
                    length: bytes.len() as u16,
                    code,
                };
            }
        }
        self.codes.push(code);
        code != SPILL
    }

    fn push_none(&mut self) {
        self.codes.push(0);
    }

    fn fill(
        self,
        py: Python<'_>,
        seq: &Bound<'_, PyAny>,
        mut index: usize,
        spills: &StringColumn,
        frozen: bool,
    ) -> PyResult<usize> {
        let mut keys = vec![None; self.dictionary.len()];
        for (key, code) in self.dictionary {
            keys[usize::from(code) - 1] = Some(key);
        }
        let mut pool = Vec::with_capacity(keys.len() + 1);
        pool.push(py.None().into_bound(py));
        let ascii = spills.bytes.len() >= 4096 && spills.bytes.is_ascii();
        let mut raw = spills.values();
        for code in self.codes {
            let obj = if code == SPILL {
                let bytes = raw.next().flatten().unwrap();
                unsafe { new_field_str(py, bytes, ascii)? }
            } else {
                let id = usize::from(code);
                // Decode entries only when encountered, so an earlier invalid
                // spilled value wins even if a later dictionary key is invalid.
                if id == pool.len() {
                    let bytes = keys[id - 1].as_deref().unwrap();
                    let obj = unsafe { new_py_str(py, bytes)? };
                    pool.push(unsafe { Bound::from_owned_ptr(py, obj) });
                }
                pool[id].clone().into_ptr()
            };
            unsafe { set_seq_item_unchecked(seq.as_ptr(), index, obj, frozen) };
            index += 1;
        }
        Ok(index)
    }
}
