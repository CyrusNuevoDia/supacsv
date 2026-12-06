use std::{convert::Infallible, sync::mpsc, thread};

use super::{HeaderMode, PyRowSink, StringColumnCache};
use crate::core::cast::{AutoCast, autocast_unquoted};
use crate::core::scanner::{Control, RowSink, ScanConfig, scan_csv, scan_csv_keep_empty};
use crate::py_util::{new_field_str, new_py_bigint, new_py_bool, new_py_f64, new_py_i64};
use pyo3::{ffi, prelude::*};

const BLOCK_SIZE: usize = 256 * 1024;

#[derive(Copy, Clone)]
enum Kind {
    Source,
    Escaped,
    Int,
    Float,
    Bool,
    BigInt,
}

#[derive(Copy, Clone)]
struct Schema {
    header: bool,
    width: Option<usize>,
    cast: bool,
}

struct Block<'a, const LINES: bool> {
    source: &'a [u8],
    schema: Schema,
    final_block: bool,
    open_quote: bool,
    complete_bytes: usize,
    row_ends: Vec<u32>,
    // Keeping kinds separate packs an integer, float or two u32 offsets into one word.
    kinds: Vec<Kind>,
    values: Vec<u64>,
    escaped: Vec<u8>,
    physical_lines: Vec<u32>,
    embedded: u32,
    complete_rows: usize,
}

impl<'a, const LINES: bool> Block<'a, LINES> {
    fn scan(source: &'a [u8], cfg: ScanConfig<'_>, schema: Schema, final_block: bool) -> Self {
        let mut block = Self {
            source,
            schema,
            final_block,
            open_quote: false,
            complete_bytes: 0,
            row_ends: Vec::new(),
            kinds: Vec::with_capacity(source.len() / 12),
            values: Vec::with_capacity(source.len() / 12),
            escaped: Vec::new(),
            physical_lines: Vec::new(),
            embedded: 0,
            complete_rows: 0,
        };
        let Ok(()) = scan_csv_keep_empty(source, cfg, &mut block);
        if final_block || !block.open_quote {
            block.complete_bytes = source.len();
        } else if LINES {
            // Blank records after the last confirmed byte offset are replayed with the partial record.
            block.row_ends.truncate(block.complete_rows);
            block.physical_lines.truncate(block.complete_rows);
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
        let source = if matches!(kind, Kind::Escaped) {
            self.escaped.as_slice()
        } else {
            self.source
        };
        let start = (word >> 32) as usize;
        &source[start..start + word as u32 as usize]
    }

    #[inline(always)]
    fn box_field<const CACHE: bool>(
        &self,
        sink: &mut PyRowSink<'_, CACHE>,
        col: usize,
        kind: Kind,
        word: u64,
    ) -> PyResult<*mut ffi::PyObject> {
        match kind {
            Kind::Int => unsafe { new_py_i64(sink.py, word as i64) },
            Kind::Float => unsafe { new_py_f64(sink.py, f64::from_bits(word)) },
            Kind::Bool => Ok(unsafe { new_py_bool(word != 0) }),
            Kind::BigInt => unsafe { new_py_bigint(sink.py, self.bytes(kind, word)) },
            Kind::Source | Kind::Escaped => {
                let bytes = self.bytes(kind, word);
                if CACHE && let Some(cache) = sink.string_columns.get_mut(col) {
                    cache.decode(sink.py, bytes, sink.source_is_ascii)
                } else {
                    unsafe { new_field_str(sink.py, bytes, sink.source_is_ascii) }
                }
            }
        }
    }

    fn append<const CACHE: bool, const OBJECTS: bool>(
        &self,
        sink: &mut PyRowSink<'_, CACHE>,
        lines: &mut Option<(&mut usize, &mut Vec<usize>)>,
    ) -> PyResult<()> {
        let mut start = 0;
        for (r, &end) in self.row_ends.iter().enumerate() {
            let end = end as usize;
            let fields = self.kinds[start..end]
                .iter()
                .copied()
                .zip(self.values[start..end].iter().copied());
            let width = end - start;
            start = end;
            if OBJECTS && sink.need_header {
                sink.init_headers(
                    fields
                        .map(|(kind, word)| self.bytes(kind, word).to_vec())
                        .collect(),
                )?;
                continue;
            }
            let ptr = if OBJECTS {
                let template = sink
                    .dict_template
                    .as_ref()
                    .expect("bulk object rows have a template");
                unsafe { ffi::PyDict_Copy(template.as_ptr()) }
            } else {
                unsafe { ffi::PyList_New(width as _) }
            };
            let row = unsafe { Bound::<PyAny>::from_owned_ptr_or_err(sink.py, ptr)? };
            for (col, (kind, word)) in fields.enumerate() {
                let value = self.box_field(sink, col, kind, word)?;
                if OBJECTS {
                    let rc =
                        unsafe { ffi::PyDict_SetItem(ptr, sink.header_keys.items[col], value) };
                    unsafe { ffi::Py_DECREF(value) };
                    if rc < 0 {
                        return Err(PyErr::fetch(sink.py));
                    }
                } else {
                    unsafe { ffi::PyList_SET_ITEM(ptr, col as _, value) };
                }
            }
            if OBJECTS {
                for &key in &sink.header_keys.items[width..] {
                    if unsafe { ffi::PyDict_SetItem(ptr, key, ffi::Py_None()) } < 0 {
                        return Err(PyErr::fetch(sink.py));
                    }
                }
            }
            sink.rows.push(row.into_ptr());
            if CACHE && sink.emitted == 0 {
                sink.string_columns
                    .resize_with(width.min(128), StringColumnCache::probing);
            }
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
        self.schema.width.is_none_or(|n| col < n)
    }
    fn max_keep_col(&self) -> Option<usize> {
        self.schema.width.and_then(|w| w.checked_sub(1))
    }
    fn begin_row(&mut self) -> Result<(), Infallible> {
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
    fn cell(&mut self, _: usize, bytes: &[u8], quoted: bool) -> Result<(), Infallible> {
        let (kind, word) = if self.schema.cast && !self.schema.header && !quoted {
            match autocast_unquoted(bytes) {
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
            self.string_span(bytes)
        };
        self.kinds.push(kind);
        self.values.push(word);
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
            self.row_ends.push(self.values.len() as u32);
            if self.schema.header {
                self.schema.header = false;
                self.schema.width = Some(width);
            }
        }
        Ok(Control::Continue)
    }
}

pub(super) fn parse<const CACHE: bool>(
    py: Python<'_>,
    data: &[u8],
    cfg: ScanConfig<'_>,
    header: HeaderMode,
    cast: bool,
    ascii: bool,
) -> PyResult<Py<PyAny>> {
    let mut sink = PyRowSink::<CACHE>::new(
        py,
        header,
        cast,
        None,
        None,
        None,
        (data.len() / 64).clamp(16, 262_144),
    )?;
    sink.source_is_ascii = ascii;
    let consumed = process::<CACHE, false>(data, cfg, BLOCK_SIZE, &mut sink, None)?;
    if consumed < data.len() {
        scan_csv(&data[consumed..], cfg, &mut sink)?;
    }
    sink.take_all()
}

/// The splitter owns this buffer and has already applied BOM, skip and detection.
/// Retain the same key objects across reads, including duplicate header names.
pub(crate) fn stream_batch(
    py: Python<'_>,
    data: &[u8],
    cfg: ScanConfig<'_>,
    cast: bool,
    keys: &[Py<PyAny>],
    template: Option<&Py<PyAny>>,
    lines: Option<(&mut usize, &mut Vec<usize>)>,
) -> PyResult<(usize, crate::py_util::OwnedPyVec)> {
    let mut sink = PyRowSink::<false>::new(py, HeaderMode::None, cast, None, None, None, 2048)?;
    sink.has_header = template.is_some();
    sink.dict_template = template.map(|d| d.clone_ref(py));
    sink.header_keys
        .items
        .extend(keys.iter().map(|key| key.clone_ref(py).into_ptr()));
    sink.source_is_ascii = data.is_ascii();
    let consumed = if lines.is_some() {
        process::<false, true>(data, cfg, 32 * 1024, &mut sink, lines)?
    } else {
        process::<false, false>(data, cfg, 32 * 1024, &mut sink, None)?
    };
    Ok((
        consumed,
        std::mem::replace(&mut sink.rows, crate::py_util::OwnedPyVec::with_capacity(0)),
    ))
}

fn process<const CACHE: bool, const LINES: bool>(
    data: &[u8],
    cfg: ScanConfig<'_>,
    block_size: usize,
    sink: &mut PyRowSink<'_, CACHE>,
    mut lines: Option<(&mut usize, &mut Vec<usize>)>,
) -> PyResult<usize> {
    let py = sink.py;
    let mut schema = Schema {
        header: sink.need_header,
        width: (!sink.need_header && sink.has_header).then_some(sink.header_keys.items.len()),
        cast: sink.cast_auto,
    };
    let mut tail = data;
    thread::scope(|scope| -> PyResult<()> {
        let (tx, mut rx) = mpsc::sync_channel(1);
        let Ok(producer) = thread::Builder::new().spawn_scoped(scope, move || {
            let mut remaining = data;
            while !remaining.is_empty() {
                let last = remaining.len() <= block_size;
                let n = if last {
                    remaining.len()
                } else {
                    let Some(i) = memchr::memrchr(b'\n', &remaining[..block_size]) else {
                        break;
                    };
                    i + 1
                };
                let block = Block::<LINES>::scan(&remaining[..n], cfg, schema, last);
                let used = block.complete_bytes;
                if used == 0 {
                    break;
                }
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
                    block.append::<CACHE, true>(sink, &mut lines)?;
                } else {
                    block.append::<CACHE, false>(sink, &mut lines)?;
                }
                tail = &tail[block.complete_bytes..];
            }
            Ok(())
        })();
        // On a Python allocation or decoding error the worker can be blocked sending its next block.
        drop(rx);
        let _ = producer.join();
        result
    })?;
    Ok(data.len() - tail.len())
}
