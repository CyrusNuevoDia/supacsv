//! Speculatively encode a prefix of an exact sequence. Only the caller communicates
//! with Python. Unsupported records remain with the ordinary live iterator.
use super::{ascii, dict::dense, stringio::Target};
use pyo3::{ffi, prelude::*};
use std::{mem::MaybeUninit, slice};

type Object = *mut ffi::PyObject;

struct Table<'a> {
    rows: &'a [Object],
    names: Option<&'a [Object]>,
    delimiter: u8,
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
pub(super) const MIN_ROWS: usize = 8192;
const ROWS_PER_TASK: usize = 4096;
const WORKERS: usize = 6;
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
}

impl Table<'_> {
    fn encode(&self, start: usize, end: usize, storage: &mut [MaybeUninit<u8>]) -> Written {
        let mut written = Written {
            rows: 0,
            bytes: 0,
            all_short: true,
        };
        for &row in &self.rows[start..end] {
            let space = &mut storage[written.bytes..];
            let length = unsafe {
                if let Some(names) = self.names {
                    if (*row).ob_type != &raw mut ffi::PyDict_Type {
                        break;
                    }
                    dense::values(row, names)
                        .and_then(|values| ascii::batch_record(space, self.delimiter, values))
                } else {
                    sequence(row).and_then(|items| {
                        ascii::batch_record(space, self.delimiter, items.iter().copied())
                    })
                }
            };
            let Some(length) = length else {
                break;
            };
            written.all_short &= length <= 256;
            written.rows += 1;
            written.bytes += length;
        }
        written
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
    let py = rows.py();
    let total_rows = rows.len()?;
    if total_rows < MIN_ROWS {
        return Ok(0);
    }
    let lanes = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(WORKERS)
        .min(total_rows.div_ceil(ROWS_PER_TASK));
    let capacity = TASK_BYTES * lanes;
    let Some(mut arena) = Storage::new(capacity) else {
        return Ok(0);
    };
    let mut cursor = 0;
    loop {
        let mut results = [Written::default(); WORKERS];
        let end = {
            let items = unsafe { sequence(rows.as_ptr()).unwrap() };
            if cursor >= items.len() {
                return Ok(cursor);
            }
            let names = fields.map(|seq| unsafe { sequence(seq.as_ptr()).unwrap() });
            let table = Table {
                rows: items,
                names,
                delimiter,
            };
            let end = items.len().min(cursor + ROWS_PER_TASK * lanes);
            std::thread::scope(|scope| {
                let mut parts = arena.bytes()[..capacity]
                    .as_chunks_mut::<TASK_BYTES>()
                    .0
                    .iter_mut()
                    .zip(&mut results)
                    .enumerate()
                    .take((end - cursor).div_ceil(ROWS_PER_TASK));
                let (first, result) = parts.next().unwrap().1;
                for (i, (storage, result)) in parts {
                    let start = cursor + i * ROWS_PER_TASK;
                    let stop = end.min(start + ROWS_PER_TASK);
                    let t = &table;
                    let _ = std::thread::Builder::new().spawn_scoped(scope, move || {
                        *result = t.encode(start, stop, storage);
                    });
                }
                *result = table.encode(cursor, end.min(cursor + ROWS_PER_TASK), first);
            });
            end
        };
        if cursor == 0 {
            let Written {
                rows: count, bytes, ..
            } = results[0];
            if count == ROWS_PER_TASK {
                target.suggest_size(bytes.saturating_mul(total_rows) / count);
            }
        }
        for (buf, result) in arena.bytes()[..capacity]
            .as_chunks::<TASK_BYTES>()
            .0
            .iter()
            .zip(results)
        {
            let expected = (end - cursor).min(ROWS_PER_TASK);
            let mut pending =
                unsafe { slice::from_raw_parts(buf.as_ptr().cast::<u8>(), result.bytes) };
            while pending.len() > FLUSH {
                let Some(last) = memchr::memrchr(b'\n', &pending[..FLUSH]) else {
                    break;
                };
                target.write_batch(py, &pending[..=last], result.all_short)?;
                pending = &pending[last + 1..];
            }
            target.write_batch(py, pending, result.all_short)?;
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
