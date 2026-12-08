use pyo3::{Python, ffi};
use std::sync::OnceLock;

// CPython 3.12–3.15, Include/internal/pycore_dict.h. The indices start
// immediately after this header. DK_UNICODE_ENTRIES skips their byte count.
#[repr(C)]
struct Keys {
    refcnt: isize,
    log2_size: u8,
    log2_index_bytes: u8,
    kind: u8,
    version: u32,
    usable: isize,
    nentries: isize,
}

#[repr(C)]
pub(crate) struct Entry {
    pub(crate) key: *mut ffi::PyObject,
    pub(crate) value: *mut ffi::PyObject,
}

pub(crate) fn supported(py: Python<'_>) -> bool {
    static SUPPORTED: OnceLock<bool> = OnceLock::new();
    *SUPPORTED.get_or_init(|| {
        cfg!(all(target_endian = "little", target_pointer_width = "64"))
            && size_of::<ffi::PyObject>() == 2 * size_of::<usize>()
            && (12..=15).contains(&py.version_info().minor)
    })
}

/// Borrow insertion-ordered key/value pairs from a combined, dense Unicode dict.
///
/// The caller must establish `supported`, own the exact dict or pin its owner,
/// and prevent all mutations until the returned slice is no longer in use.
#[inline]
pub(crate) unsafe fn entries<'a>(
    row: *mut ffi::PyObject,
    expected_len: usize,
) -> Option<&'a [Entry]> {
    unsafe {
        let dict = &*row.cast::<ffi::PyDictObject>();
        if !dict.ma_values.is_null() || dict.ma_used as usize != expected_len {
            return None;
        }
        // Empty dicts may use CPython's static keys singleton. There are no
        // entries to borrow, so do not form a pointer beyond its tiny indices.
        if expected_len == 0 {
            return Some(&[]);
        }
        let keys = dict.ma_keys.cast::<Keys>();
        // DICT_KEYS_UNICODE (1) has two-pointer entries. Deleted keys leave
        // holes, so only this equality proves every entry contains a live pair.
        if (*keys).kind != 1 || (*keys).nentries != dict.ma_used {
            return None;
        }
        let indices = keys.add(1).cast::<u8>();
        let entries = indices.add(1usize << (*keys).log2_index_bytes).cast();
        Some(std::slice::from_raw_parts(entries, expected_len))
    }
}

/// Borrow all live insertion-ordered key/value pairs from a combined, dense Unicode dict
/// regardless of its length.
#[inline]
pub(crate) unsafe fn entries_all<'a>(row: *mut ffi::PyObject) -> Option<&'a [Entry]> {
    unsafe {
        let dict = &*row.cast::<ffi::PyDictObject>();
        if !dict.ma_values.is_null() {
            return None;
        }
        let used = dict.ma_used as usize;
        if used == 0 {
            return Some(&[]);
        }
        let keys = dict.ma_keys.cast::<Keys>();
        if (*keys).kind != 1 || (*keys).nentries != dict.ma_used {
            return None;
        }
        let indices = keys.add(1).cast::<u8>();
        let entries = indices.add(1usize << (*keys).log2_index_bytes).cast();
        Some(std::slice::from_raw_parts(entries, used))
    }
}

/// Mutably borrow entries of a freshly-created, unshared combined dense Unicode dict.
#[inline]
pub(crate) unsafe fn entries_mut<'a>(
    row: *mut ffi::PyObject,
    expected_len: usize,
) -> Option<&'a mut [Entry]> {
    unsafe {
        let dict = &*row.cast::<ffi::PyDictObject>();
        if !dict.ma_values.is_null() || dict.ma_used as usize != expected_len {
            return None;
        }
        if expected_len == 0 {
            return Some(&mut []);
        }
        let keys = dict.ma_keys.cast::<Keys>();
        if (*keys).refcnt != 1 || (*keys).kind != 1 || (*keys).nentries != dict.ma_used {
            return None;
        }
        let indices = keys.add(1).cast::<u8>();
        let entries = indices.add(1usize << (*keys).log2_index_bytes).cast();
        Some(std::slice::from_raw_parts_mut(entries, expected_len))
    }
}

/// Exact Unicode keys in insertion order can be projected without hashing.
/// A null sentinel asks the encoder to discard this incomplete record.
#[inline]
pub(in crate::py_writer) unsafe fn values<'a>(
    row: *mut ffi::PyObject,
    names: &'a [*mut ffi::PyObject],
) -> Option<impl ExactSizeIterator<Item = *mut ffi::PyObject> + 'a> {
    Some(
        unsafe { entries(row, names.len())? }
            .iter()
            .zip(names)
            .map(|(entry, &name)| {
                if entry.key == name {
                    entry.value
                } else {
                    std::ptr::null_mut()
                }
            }),
    )
}
