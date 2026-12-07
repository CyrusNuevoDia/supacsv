//! Speculatively encode a prefix of an exact sequence. Only the caller communicates
//! with Python. Unsupported records remain with the ordinary live iterator.
use super::{ascii, dict::dense, stringio::Target};
use crate::core::pool::run_mut_slice;
use pyo3::{ffi, prelude::*};
use std::{mem::MaybeUninit, slice};

type Object = *mut ffi::PyObject;

struct Table<'a> {
    rows: &'a [Object],
    names: Option<&'a [Object]>,
    frozendict_type: Option<*mut ffi::PyTypeObject>,
    delimiter: u8,
    allow_utf8: bool,
}

// While a Table is borrowed by workers the parent holds the classic GIL,
// owns both containers, and runs no Python APIs. The join ends every
// borrow before the parent writes or runs an ordinary row conversion.
unsafe impl Sync for Table<'_> {}

pub(super) unsafe fn sequence<'a>(row: Object) -> Option<&'a [Object]> {
    unsafe {
        let ty = (*row).ob_type;
        let (items, len) = if ty == &raw mut ffi::PyList_Type {
            let list = row.cast::<ffi::PyListObject>();
            ((*list).ob_item, (*list).ob_base.ob_size)
        } else if ty == &raw mut ffi::PyTuple_Type {
            let tuple = row.cast::<ffi::PyTupleObject>();
            (
                (&raw mut (*tuple).ob_item).cast::<Object>(),
                (*tuple).ob_base.ob_size,
            )
        } else {
            return None;
        };
        Some(if len == 0 {
            &[]
        } else {
            slice::from_raw_parts(items, len as usize)
        })
    }
}

const FLUSH: usize = 65536;
pub(super) const MIN_ROWS: usize = 2048;
const ROWS_PER_TASK: usize = 4096;
const TASK_BYTES: usize = 896 * 1024;

// Anonymous pages are returned to the OS as soon as encoding finishes.
// This keeps the caller's subsequent StringIO.getvalue copy from overlapping
// with freed, resident scratch in the macOS allocator.
#[cfg(target_os = "macos")]
struct Storage {
    data: *mut MaybeUninit<u8>,
    len: usize,
}
#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn mmap(
        address: *mut std::ffi::c_void,
        len: usize,
        prot: i32,
        flags: i32,
        fd: i32,
        offset: i64,
    ) -> *mut std::ffi::c_void;
    fn munmap(address: *mut std::ffi::c_void, len: usize) -> i32;
}
#[cfg(target_os = "macos")]
impl Storage {
    fn new(len: usize) -> Option<Self> {
        // Darwin sys/mman.h: read/write private anonymous pages.
        const READ_WRITE: i32 = 0x1 | 0x2;
        const PRIVATE_ANON: i32 = 0x0002 | 0x1000;
        let data = unsafe { mmap(std::ptr::null_mut(), len, READ_WRITE, PRIVATE_ANON, -1, 0) };
        if data.addr() == usize::MAX {
            return None;
        }
        Some(Self {
            data: data.cast(),
            len,
        })
    }
    fn bytes(&mut self) -> &mut [MaybeUninit<u8>] {
        unsafe { slice::from_raw_parts_mut(self.data, self.len) }
    }
}
#[cfg(target_os = "macos")]
impl Drop for Storage {
    fn drop(&mut self) {
        unsafe {
            munmap(self.data.cast(), self.len);
        }
    }
}
#[cfg(not(target_os = "macos"))]
struct Storage(Vec<u8>);
#[cfg(not(target_os = "macos"))]
impl Storage {
    fn new(len: usize) -> Option<Self> {
        let mut data = Vec::new();
        data.try_reserve_exact(len).ok()?;
        Some(Self(data))
    }
    fn bytes(&mut self) -> &mut [MaybeUninit<u8>] {
        self.0.spare_capacity_mut()
    }
}

#[derive(Clone, Copy, Default)]
struct Written {
    rows: usize,
    bytes: usize,
    all_short: bool,
    is_ascii: bool,
}

impl Table<'_> {
    fn encode(&self, start: usize, end: usize, storage: &mut [MaybeUninit<u8>]) -> Written {
        if self.allow_utf8 {
            self.encode_inner::<true>(start, end, storage)
        } else {
            self.encode_inner::<false>(start, end, storage)
        }
    }

    fn encode_inner<const UTF8: bool>(
        &self,
        start: usize,
        end: usize,
        storage: &mut [MaybeUninit<u8>],
    ) -> Written {
        let mut written = Written {
            rows: 0,
            bytes: 0,
            all_short: true,
            is_ascii: true,
        };
        let mut scratch = ascii::BatchScratch::new();
        for &row in &self.rows[start..end] {
            let space = &mut storage[written.bytes..];
            let mut row_ascii = true;
            let length = unsafe {
                if let Some(names) = self.names {
                    let ty = (*row).ob_type;
                    if ty != &raw mut ffi::PyDict_Type && self.frozendict_type != Some(ty) {
                        break;
                    }
                    dense::values(row, names).and_then(|values| {
                        ascii::batch_record_with_scratch::<UTF8>(
                            space,
                            self.delimiter,
                            values,
                            &mut scratch,
                            &mut row_ascii,
                        )
                    })
                } else {
                    sequence(row).and_then(|items| {
                        ascii::batch_record_with_scratch::<UTF8>(
                            space,
                            self.delimiter,
                            items.iter().copied(),
                            &mut scratch,
                            &mut row_ascii,
                        )
                    })
                }
            };
            let Some(length) = length else {
                break;
            };
            written.all_short &= length <= 256;
            written.is_ascii &= row_ascii;
            written.rows += 1;
            written.bytes += length;
        }
        written
    }
}

fn write_utf8_slice(py: Python<'_>, write: &Py<PyAny>, bytes: &[u8]) -> PyResult<()> {
    let raw = unsafe {
        ffi::PyUnicode_FromStringAndSize(bytes.as_ptr().cast(), bytes.len() as ffi::Py_ssize_t)
    };
    let text = unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, raw)? };
    write.call1(py, (text,)).map(drop)
}

fn write_utf8_batch(
    py: Python<'_>,
    write: &Py<PyAny>,
    bytes: &[u8],
    first_separate: bool,
) -> PyResult<()> {
    if bytes.is_empty() {
        return Ok(());
    }
    let mut bytes = bytes;
    if first_separate {
        let end = memchr::memchr(b'\n', bytes).unwrap() + 1;
        write_utf8_slice(py, write, &bytes[..end])?;
        bytes = &bytes[end..];
        if bytes.is_empty() {
            return Ok(());
        }
    }
    let raw = unsafe {
        ffi::PyUnicode_FromStringAndSize(bytes.as_ptr().cast(), bytes.len() as ffi::Py_ssize_t)
    };
    match unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, raw) } {
        Ok(text) => write.call1(py, (text,)).map(drop),
        Err(error)
            if (error.is_instance_of::<pyo3::exceptions::PyMemoryError>(py)
                || error.is_instance_of::<pyo3::exceptions::PyOverflowError>(py))
                && bytes[..bytes.len() - 1].contains(&b'\n') =>
        {
            for row in bytes.split_inclusive(|&c| c == b'\n') {
                write_utf8_slice(py, write, row)?;
            }
            Ok(())
        }
        Err(error) => Err(error),
    }
}

// A Target authenticates the bound StringIO.write and checks the classic
// CPython layout before any native worker receives container pointers.
pub(super) fn prefix(
    rows: &Bound<'_, PyAny>,
    fields: Option<&Bound<'_, PyAny>>,
    delimiter: u8,
    target: &mut Target<'_>,
) -> PyResult<usize> {
    prefix_inner(rows, fields, delimiter, target, None)
}

pub(super) fn prefix_utf8(
    rows: &Bound<'_, PyAny>,
    fields: Option<&Bound<'_, PyAny>>,
    delimiter: u8,
    target: &mut Target<'_>,
    write: &Py<PyAny>,
) -> PyResult<usize> {
    prefix_inner(rows, fields, delimiter, target, Some(write))
}

fn prefix_inner(
    rows: &Bound<'_, PyAny>,
    fields: Option<&Bound<'_, PyAny>>,
    delimiter: u8,
    target: &mut Target<'_>,
    utf8_write: Option<&Py<PyAny>>,
) -> PyResult<usize> {
    let py = rows.py();
    let total_rows = rows.len()?;
    if total_rows < MIN_ROWS {
        return Ok(0);
    }
    let lanes = crate::core::worker_budget(usize::MAX, total_rows.div_ceil(ROWS_PER_TASK));
    let capacity = TASK_BYTES * lanes;
    let Some(mut arena) = Storage::new(capacity) else {
        return Ok(0);
    };
    let allow_utf8 = utf8_write.is_some() && ascii::unicode_direct_supported(py);
    let builtin_frozendict = if crate::py_encode::parallel::frozendict_dense_supported(py) {
        py.import("builtins")
            .ok()
            .and_then(|m| m.getattr("frozendict").ok())
    } else {
        None
    };
    let frozendict_type = builtin_frozendict
        .as_ref()
        .map(|t| t.as_ptr().cast::<ffi::PyTypeObject>());
    let mut results = vec![Written::default(); lanes];
    let mut cursor = 0;
    let mut written_any = false;
    loop {
        results.fill(Written::default());
        let end = {
            let items = unsafe { sequence(rows.as_ptr()).unwrap() };
            if cursor >= items.len() {
                return Ok(cursor);
            }
            let names = fields.map(|seq| unsafe { sequence(seq.as_ptr()).unwrap() });
            let table = Table {
                rows: items,
                names,
                frozendict_type,
                delimiter,
                allow_utf8,
            };
            let end = items.len().min(cursor + ROWS_PER_TASK * lanes);
            let task_count = (end - cursor).div_ceil(ROWS_PER_TASK);
            let mut tasks: Vec<(&mut [MaybeUninit<u8>; TASK_BYTES], &mut Written)> = arena.bytes()
                [..capacity]
                .as_chunks_mut::<TASK_BYTES>()
                .0
                .iter_mut()
                .zip(&mut results)
                .take(task_count)
                .collect();
            run_mut_slice(&mut tasks, |i, (storage, result)| {
                let start = cursor + i * ROWS_PER_TASK;
                let stop = end.min(start + ROWS_PER_TASK);
                **result = table.encode(start, stop, &mut storage[..]);
            });
            end
        };
        if cursor == 0 {
            let Written {
                rows: count,
                bytes,
                is_ascii,
                ..
            } = results[0];
            if is_ascii && count == ROWS_PER_TASK {
                target.suggest_size(bytes.saturating_mul(total_rows) / count);
            }
        }
        for (buf, &result) in arena.bytes()[..capacity]
            .as_chunks::<TASK_BYTES>()
            .0
            .iter()
            .zip(&results)
        {
            let expected = (end - cursor).min(ROWS_PER_TASK);
            let mut pending =
                unsafe { slice::from_raw_parts(buf.as_ptr().cast::<u8>(), result.bytes) };
            let mut flush_slice = |slice: &[u8]| -> PyResult<()> {
                if slice.is_empty() {
                    return Ok(());
                }
                if result.is_ascii {
                    target.write_batch(py, slice, result.all_short)?;
                } else {
                    write_utf8_batch(py, utf8_write.unwrap(), slice, !written_any)?;
                }
                written_any = true;
                Ok(())
            };
            while pending.len() > FLUSH {
                let Some(last) = memchr::memrchr(b'\n', &pending[..FLUSH]) else {
                    break;
                };
                flush_slice(&pending[..=last])?;
                pending = &pending[last + 1..];
            }
            flush_slice(pending)?;
            cursor += result.rows;
            if result.rows != expected {
                return Ok(cursor);
            }
            if cursor == end {
                break;
            }
        }
    }
}
