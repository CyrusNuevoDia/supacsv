use super::StringColumn;
use crate::py_util::{new_field_str, new_py_none, new_py_str, set_list_item_unchecked};
use pyo3::prelude::*;

/// A worker either encodes repeated values or borrows fields from its immutable input.
pub(super) enum WorkerStrings {
    Repeated(StringEncoder),
    Source(SourceFields),
}

impl WorkerStrings {
    pub(super) fn new(rows: usize, distinct: Option<usize>, partition: SourcePartition) -> Self {
        match distinct {
            Some(n) => Self::Repeated(StringEncoder::new(rows, n)),
            None => Self::Source(SourceFields::new(rows, partition)),
        }
    }

    pub(super) fn push(&mut self, bytes: &[u8]) -> bool {
        match self {
            Self::Repeated(s) => s.push(bytes),
            Self::Source(s) => s.push(bytes),
        }
    }

    pub(super) fn push_none(&mut self) {
        match self {
            Self::Repeated(s) => s.push_none(),
            Self::Source(s) => s.push_none(),
        }
    }

    pub(super) fn len(&self) -> usize {
        match self {
            Self::Repeated(s) => s.codes.len(),
            Self::Source(s) => s.codes.len(),
        }
    }

    pub(super) fn fill(
        self,
        py: Python<'_>,
        list: &Bound<'_, PyAny>,
        index: usize,
        source: &[u8],
        spills: &StringColumn,
    ) -> PyResult<usize> {
        match self {
            Self::Repeated(s) => s.fill(py, list, index, spills),
            Self::Source(s) => s.fill(py, list, index, source, spills),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct SourcePartition {
    pub(super) address: usize,
    pub(super) offset: usize,
    pub(super) length: usize,
    pub(super) ascii: bool,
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
        list: &Bound<'_, PyAny>,
        mut index: usize,
        source: &[u8],
        spills: &StringColumn,
    ) -> PyResult<usize> {
        let part = self.partition;
        let bytes = &source[part.offset..part.offset + part.length];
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
                    unsafe { new_field_str(py, &bytes[start..end], part.ascii)? }
                }
            };
            unsafe { set_list_item_unchecked(list.as_ptr(), index, obj) };
            index += 1;
        }
        Ok(index)
    }
}

// Zero is missing. SPILL consumes the next value from the ordinary byte arena.
// Other codes name dictionary entries in their first-observed order.
const SPILL: u16 = u16::MAX;

pub(super) struct StringEncoder {
    codes: Vec<u16>,
    dictionary: std::collections::HashMap<Box<[u8]>, u16>,
    misses: u8,
}

impl StringEncoder {
    fn new(rows: usize, distinct: usize) -> Self {
        Self {
            codes: Vec::with_capacity(rows),
            dictionary: std::collections::HashMap::with_capacity(distinct),
            misses: 0,
        }
    }

    // A false return tells the collector to append this cell to its spill arena.
    fn push(&mut self, bytes: &[u8]) -> bool {
        let mut code = SPILL;
        if self.misses < 64 && bytes.len() <= 256 {
            if let Some(&id) = self.dictionary.get(bytes) {
                self.misses = 0;
                code = id;
            } else if self.dictionary.len() < 2048 {
                code = self.dictionary.len() as u16 + 1;
                self.dictionary.insert(bytes.into(), code);
            } else {
                self.misses += 1;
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
        list: &Bound<'_, PyAny>,
        mut index: usize,
        spills: &StringColumn,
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
            unsafe { set_list_item_unchecked(list.as_ptr(), index, obj) };
            index += 1;
        }
        Ok(index)
    }
}
