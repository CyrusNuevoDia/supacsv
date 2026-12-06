use pyo3::{ffi, prelude::*};

use crate::py_util::{new_field_str, py_from_borrowed_ptr};

#[inline]
pub(super) fn field_bucket(bytes: &[u8]) -> usize {
    let len = bytes.len();
    len * 13
        + usize::from(bytes[0]) * 7
        + usize::from(bytes[len / 2]) * 3
        + usize::from(bytes[len - 1])
}

// This sample selects a row builder, so quoted delimiters or a partial final field
// can only affect the estimated repeat rate. The actual parser always scans from byte zero.
pub(super) fn sample_has_repeated_fields(data: &[u8], delim: u8) -> bool {
    let mut slots = [None; 256];
    let (mut fields, mut repeats) = (0, 0);
    for line in data[..data.len().min(16_384)].split(|ch| matches!(ch, b'\r' | b'\n')) {
        for (col, field) in line.split(|&ch| ch == delim).take(128).enumerate() {
            if (2..=256).contains(&field.len()) {
                let slot = &mut slots[(field_bucket(field) + col * 37) & 255];
                let candidate = (col, field);
                if *slot == Some(candidate) {
                    repeats += 1;
                }
                *slot = Some(candidate);
                fields += 1;
            }
        }
    }
    repeats >= 8 && repeats * 8 >= fields
}

struct CachedField {
    bytes: Box<[u8]>,
    value: Py<PyAny>,
}

// A small per-column dictionary avoids repeated Unicode decoding and allocation for
// categorical fields. Distinct values exhaust the miss budget and disable the probe.
pub(super) struct StringColumnCache {
    entries: Vec<Option<CachedField>>,
    misses_left: u8,
}

impl StringColumnCache {
    pub(super) fn probing() -> Self {
        Self {
            entries: Vec::new(),
            misses_left: 16,
        }
    }

    #[inline]
    pub(super) fn decode(
        &mut self,
        py: Python<'_>,
        bytes: &[u8],
        source_is_ascii: bool,
    ) -> PyResult<*mut ffi::PyObject> {
        if self.misses_left == 0 || !(2..=256).contains(&bytes.len()) {
            return unsafe { new_field_str(py, bytes, source_is_ascii) };
        }
        if self.entries.is_empty() {
            self.entries.resize_with(32, || None);
        }
        let slot = field_bucket(bytes) & 31;
        let entry = &mut self.entries[slot];
        if let Some(field) = entry
            && field.bytes.as_ref() == bytes
        {
            self.misses_left = self.misses_left.saturating_add(3).min(32);
            return Ok(field.value.clone_ref(py).into_ptr());
        }

        let value = unsafe { new_field_str(py, bytes, source_is_ascii)? };
        self.misses_left -= 1;
        if self.misses_left == 0 {
            self.entries.clear();
        } else if entry.is_none() {
            *entry = Some(CachedField {
                bytes: bytes.into(),
                value: unsafe { py_from_borrowed_ptr(py, value) },
            });
        }
        Ok(value)
    }
}
