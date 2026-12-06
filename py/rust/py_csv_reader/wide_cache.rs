// A whole quoted Unicode field may require both scanning escaped quotes and
// narrowing its code points into a fresh Python string. A bounded cache can
// reuse that work only on an exact spelling followed by a field boundary.
use pyo3::{ffi, prelude::*};

use super::CodeUnit;

const SLOTS: usize = 256;
const COLUMNS: usize = 64;
const MAX_BYTES: usize = 2048;

struct Entry {
    kind: i32,
    spelling: Box<[u8]>,
    value: Py<PyAny>,
}

pub(super) struct WideCache {
    slots: Vec<Option<Entry>>,
    probes: [u8; COLUMNS],
}

impl Default for WideCache {
    fn default() -> Self {
        Self {
            slots: Vec::new(),
            probes: [24; COLUMNS],
        }
    }
}

pub(super) enum Probe {
    Hit(usize, *mut ffi::PyObject),
    Vacant(usize),
    Skip,
}

fn bytes<T: CodeUnit>(chars: &[T]) -> &[u8] {
    // CodeUnit is implemented solely by u8, u16 and u32, all padding-free.
    unsafe { std::slice::from_raw_parts(chars.as_ptr().cast(), std::mem::size_of_val(chars)) }
}

impl WideCache {
    #[inline]
    pub(super) fn probe<T: CodeUnit>(
        &mut self,
        py: Python<'_>,
        col: usize,
        chars: &[T],
        delimiter: u8,
        limit: isize,
    ) -> Probe {
        if col >= COLUMNS || self.probes[col] == 0 || chars.len() < 3 {
            return Probe::Skip;
        }
        if self.slots.is_empty() {
            self.slots.resize_with(SLOTS, || None);
        }
        let a: u32 = chars[0].into();
        let b: u32 = chars[1].into();
        let c: u32 = chars[2].into();
        let fingerprint = a ^ b.rotate_left(9) ^ c.rotate_left(15) ^ (col as u32).wrapping_mul(37);
        let slot = (fingerprint.wrapping_mul(0x9e37_79b9) >> 24) as usize;
        let Some(entry) = &self.slots[slot] else {
            return Probe::Vacant(slot);
        };
        let n = entry.spelling.len() / std::mem::size_of::<T>();
        if T::KIND == entry.kind
            && n <= chars.len()
            && n <= limit.max(0) as usize
            && chars
                .get(n)
                .is_none_or(|&c| c.into() == u32::from(delimiter) || matches!(c.into(), 10 | 13))
            && bytes(&chars[..n]) == entry.spelling.as_ref()
        {
            self.probes[col] = self.probes[col].saturating_add(3).min(24);
            return Probe::Hit(n, entry.value.clone_ref(py).into_ptr());
        }
        self.probes[col] -= 1;
        Probe::Skip
    }

    #[inline]
    pub(super) fn remember<T: CodeUnit>(
        &mut self,
        py: Python<'_>,
        slot: usize,
        col: usize,
        chars: &[T],
        value: *mut ffi::PyObject,
    ) {
        let spelling = bytes(chars);
        if chars.len() < 2 || spelling.len() > MAX_BYTES {
            self.probes[col] = self.probes[col].saturating_sub(1);
            return;
        }
        self.slots[slot] = Some(Entry {
            kind: T::KIND,
            spelling: spelling.into(),
            value: unsafe { Bound::<PyAny>::from_borrowed_ptr(py, value).unbind() },
        });
    }
}
