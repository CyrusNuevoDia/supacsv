//! The csv.reader input unit is an iterator item, which may contain any number of
//! characters and may end without a newline. Only an open quoted field spans items.

mod canonical;
mod file_hooks;
mod wide_cache;

use file_hooks::{FileGuard, FileHooks};
use wide_cache::{Probe, WideCache};

use std::sync::atomic::{AtomicUsize, Ordering};

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::pyclass::{PyTraverseError, PyVisit};
use pyo3::types::{PyIterator, PyType};

use crate::py_csv_dict::{DictHeaderCache, DictOwner, map_fields};
use crate::py_util::{OwnedPyVec, new_compact_ascii_str};

trait CodeUnit: Copy + Into<u32> {
    const KIND: i32;

    #[inline]
    fn append(field: &mut JoinedField, chars: &[Self], _ascii: bool) {
        if chars.is_empty() {
            return;
        }
        field.wide.extend(field.narrow.drain(..).map(u32::from));
        field.wide.extend(chars.iter().copied().map(Into::into));
    }

    #[inline]
    fn find(chars: &[Self], byte: u8) -> usize {
        chars
            .iter()
            .position(|&c| c.into() == u32::from(byte))
            .unwrap_or(chars.len())
    }

    #[inline]
    fn boundary(chars: &[Self], delim: u8) -> usize {
        let delim = u32::from(delim);
        chars
            .iter()
            .position(|&c| c.into() == delim || matches!(c.into(), 10 | 13))
            .unwrap_or(chars.len())
    }

    #[inline]
    fn string(py: Python<'_>, chars: &[Self], _ascii: bool) -> PyResult<*mut ffi::PyObject> {
        let ptr = unsafe {
            ffi::PyUnicode_FromKindAndData(Self::KIND, chars.as_ptr().cast(), chars.len() as _)
        };
        if ptr.is_null() {
            return Err(PyErr::fetch(py));
        }
        Ok(ptr)
    }
}

impl CodeUnit for u8 {
    const KIND: i32 = 1;

    #[inline]
    fn append(field: &mut JoinedField, chars: &[u8], ascii: bool) {
        if field.wide.is_empty() {
            field.narrow.extend_from_slice(chars);
            field.non_ascii |= !ascii;
        } else {
            field.wide.extend(chars.iter().copied().map(u32::from));
        }
    }

    #[inline]
    fn find(chars: &[Self], byte: u8) -> usize {
        memchr::memchr(byte, chars).unwrap_or(chars.len())
    }

    #[inline]
    fn boundary(chars: &[Self], delim: u8) -> usize {
        memchr::memchr3(delim, b'\n', b'\r', chars).unwrap_or(chars.len())
    }

    #[inline]
    fn string(py: Python<'_>, chars: &[Self], ascii: bool) -> PyResult<*mut ffi::PyObject> {
        if ascii {
            return unsafe { new_compact_ascii_str(py, chars) };
        }
        // PEP 393's one-byte representation is Latin-1, not UTF-8.
        let ptr = unsafe {
            ffi::PyUnicode_FromKindAndData(Self::KIND, chars.as_ptr().cast(), chars.len() as _)
        };
        if ptr.is_null() {
            return Err(PyErr::fetch(py));
        }
        Ok(ptr)
    }
}

impl CodeUnit for u16 {
    const KIND: i32 = 2;

    #[inline]
    fn find(chars: &[u16], byte: u8) -> usize {
        let target = u16::from(byte);
        let len = chars.len();
        let mut i = 0usize;
        #[cfg(all(
            target_arch = "aarch64",
            target_feature = "neon",
            target_endian = "little"
        ))]
        unsafe {
            use std::arch::aarch64::*;
            let v_t = vdupq_n_u16(target);
            while i + 8 <= len {
                let v = vld1q_u16(chars.as_ptr().add(i));
                let eq = vceqq_u16(v, v_t);
                let bits = vget_lane_u64::<0>(vreinterpret_u64_u8(vshrn_n_u16::<4>(eq)));
                if bits != 0 {
                    return i + (bits.trailing_zeros() as usize >> 3);
                }
                i += 8;
            }
        }
        #[cfg(target_arch = "x86_64")]
        unsafe {
            use std::arch::x86_64::*;
            let v_t = _mm_set1_epi16(target as i16);
            while i + 8 <= len {
                let v = _mm_loadu_si128(chars.as_ptr().add(i).cast());
                let m = _mm_movemask_epi8(_mm_cmpeq_epi16(v, v_t)) as u32;
                if m != 0 {
                    return i + (m.trailing_zeros() as usize >> 1);
                }
                i += 8;
            }
        }
        while i < len {
            if chars[i] == target {
                return i;
            }
            i += 1;
        }
        len
    }

    #[inline]
    fn boundary(chars: &[u16], delim: u8) -> usize {
        let d = u16::from(delim);
        let len = chars.len();
        let mut i = 0usize;
        #[cfg(all(
            target_arch = "aarch64",
            target_feature = "neon",
            target_endian = "little"
        ))]
        unsafe {
            use std::arch::aarch64::*;
            let v_d = vdupq_n_u16(d);
            let v_lf = vdupq_n_u16(10);
            let v_cr = vdupq_n_u16(13);
            while i + 8 <= len {
                let v = vld1q_u16(chars.as_ptr().add(i));
                let eq = vorrq_u16(
                    vorrq_u16(vceqq_u16(v, v_d), vceqq_u16(v, v_lf)),
                    vceqq_u16(v, v_cr),
                );
                let bits = vget_lane_u64::<0>(vreinterpret_u64_u8(vshrn_n_u16::<4>(eq)));
                if bits != 0 {
                    return i + (bits.trailing_zeros() as usize >> 3);
                }
                i += 8;
            }
        }
        #[cfg(target_arch = "x86_64")]
        unsafe {
            use std::arch::x86_64::*;
            let v_d = _mm_set1_epi16(d as i16);
            let v_lf = _mm_set1_epi16(10);
            let v_cr = _mm_set1_epi16(13);
            while i + 8 <= len {
                let v = _mm_loadu_si128(chars.as_ptr().add(i).cast());
                let eq = _mm_or_si128(
                    _mm_or_si128(_mm_cmpeq_epi16(v, v_d), _mm_cmpeq_epi16(v, v_lf)),
                    _mm_cmpeq_epi16(v, v_cr),
                );
                let m = _mm_movemask_epi8(eq) as u32;
                if m != 0 {
                    return i + (m.trailing_zeros() as usize >> 1);
                }
                i += 8;
            }
        }
        while i < len {
            let c = chars[i];
            if c == d || c == 10 || c == 13 {
                return i;
            }
            i += 1;
        }
        len
    }
}

impl CodeUnit for u32 {
    const KIND: i32 = 4;

    #[inline]
    fn find(chars: &[u32], byte: u8) -> usize {
        let target = u32::from(byte);
        let len = chars.len();
        let mut i = 0usize;
        #[cfg(all(
            target_arch = "aarch64",
            target_feature = "neon",
            target_endian = "little"
        ))]
        unsafe {
            use std::arch::aarch64::*;
            let v_t = vdupq_n_u32(target);
            while i + 4 <= len {
                let v = vld1q_u32(chars.as_ptr().add(i));
                let eq = vceqq_u32(v, v_t);
                let bits = vget_lane_u64::<0>(vreinterpret_u64_u16(vshrn_n_u32::<16>(eq)));
                if bits != 0 {
                    return i + (bits.trailing_zeros() as usize >> 4);
                }
                i += 4;
            }
        }
        #[cfg(target_arch = "x86_64")]
        unsafe {
            use std::arch::x86_64::*;
            let v_t = _mm_set1_epi32(target as i32);
            while i + 4 <= len {
                let v = _mm_loadu_si128(chars.as_ptr().add(i).cast());
                let m = _mm_movemask_epi8(_mm_cmpeq_epi32(v, v_t)) as u32;
                if m != 0 {
                    return i + (m.trailing_zeros() as usize >> 2);
                }
                i += 4;
            }
        }
        while i < len {
            if chars[i] == target {
                return i;
            }
            i += 1;
        }
        len
    }

    #[inline]
    fn boundary(chars: &[u32], delim: u8) -> usize {
        let d = u32::from(delim);
        let len = chars.len();
        let mut i = 0usize;
        #[cfg(all(
            target_arch = "aarch64",
            target_feature = "neon",
            target_endian = "little"
        ))]
        unsafe {
            use std::arch::aarch64::*;
            let v_d = vdupq_n_u32(d);
            let v_lf = vdupq_n_u32(10);
            let v_cr = vdupq_n_u32(13);
            while i + 4 <= len {
                let v = vld1q_u32(chars.as_ptr().add(i));
                let eq = vorrq_u32(
                    vorrq_u32(vceqq_u32(v, v_d), vceqq_u32(v, v_lf)),
                    vceqq_u32(v, v_cr),
                );
                let bits = vget_lane_u64::<0>(vreinterpret_u64_u16(vshrn_n_u32::<16>(eq)));
                if bits != 0 {
                    return i + (bits.trailing_zeros() as usize >> 4);
                }
                i += 4;
            }
        }
        #[cfg(target_arch = "x86_64")]
        unsafe {
            use std::arch::x86_64::*;
            let v_d = _mm_set1_epi32(d as i32);
            let v_lf = _mm_set1_epi32(10);
            let v_cr = _mm_set1_epi32(13);
            while i + 4 <= len {
                let v = _mm_loadu_si128(chars.as_ptr().add(i).cast());
                let eq = _mm_or_si128(
                    _mm_or_si128(_mm_cmpeq_epi32(v, v_d), _mm_cmpeq_epi32(v, v_lf)),
                    _mm_cmpeq_epi32(v, v_cr),
                );
                let m = _mm_movemask_epi8(eq) as u32;
                if m != 0 {
                    return i + (m.trailing_zeros() as usize >> 2);
                }
                i += 4;
            }
        }
        while i < len {
            let c = chars[i];
            if c == d || c == 10 || c == 13 {
                return i;
            }
            i += 1;
        }
        len
    }
}

// Multiline and escaped fields usually contain only one-byte code points.
// Widen only when a contributing physical item actually uses wider storage.
#[derive(Default)]
struct JoinedField {
    narrow: Vec<u8>,
    wide: Vec<u32>,
    non_ascii: bool,
}

impl JoinedField {
    #[inline]
    fn len(&self) -> usize {
        self.narrow.len() + self.wide.len()
    }

    fn take(&mut self, py: Python<'_>) -> PyResult<*mut ffi::PyObject> {
        if self.wide.is_empty() {
            let field = u8::string(py, &self.narrow, !self.non_ascii)?;
            self.narrow.clear();
            self.non_ascii = false;
            Ok(field)
        } else {
            let field = u32::string(py, &self.wide, false)?;
            self.wide.clear();
            self.non_ascii = false;
            Ok(field)
        }
    }
}

thread_local! {
    // Empty buffers may move between readers. Reentrant reads take their own
    // buffers because the active record holds its allocation until it returns.
    static RECORD_BUFFERS: std::cell::Cell<(Vec<*mut ffi::PyObject>, JoinedField)> =
        std::cell::Cell::default();
}

struct Record {
    fields: OwnedPyVec,
    joined: JoinedField,
    open_quote: bool,
}

impl Drop for Record {
    fn drop(&mut self) {
        // On errors the OwnedPyVec destructor releases any partially built row.
        let fields = if self.fields.items.is_empty() && self.fields.items.capacity() <= 256 {
            std::mem::take(&mut self.fields.items)
        } else {
            Vec::new()
        };
        let mut joined = std::mem::take(&mut self.joined);
        if joined.narrow.capacity() > 4096 {
            joined.narrow = Vec::new();
        }
        if joined.wide.capacity() > 1024 {
            joined.wide = Vec::new();
        }
        joined.narrow.clear();
        joined.wide.clear();
        joined.non_ascii = false;
        let _ = RECORD_BUFFERS.try_with(|buffers| buffers.set((fields, joined)));
    }
}

impl Record {
    fn new() -> Self {
        let (items, joined) = RECORD_BUFFERS
            .try_with(std::cell::Cell::take)
            .unwrap_or_default();
        Self {
            fields: OwnedPyVec { items },
            joined,
            open_quote: false,
        }
    }

    #[inline]
    fn append<T: CodeUnit>(&mut self, chars: &[T], ascii: bool) {
        T::append(&mut self.joined, chars, ascii);
    }

    #[inline]
    fn finish<T: CodeUnit>(&mut self, py: Python<'_>, chars: &[T], ascii: bool) -> PyResult<()> {
        let field = if self.joined.len() == 0 {
            T::string(py, chars, ascii)?
        } else {
            self.append(chars, ascii);
            self.joined.take(py)?
        };
        self.fields.push(field);
        Ok(())
    }
}

#[pyclass(frozen, name = "CSVReader")]
pub struct CsvReader {
    lines: Py<PyIterator>,
    file: Option<FileHooks>,
    #[pyo3(get)]
    dialect: Py<PyAny>,
    delimiter: u8,
    field_size_limit: Py<PyAny>,
    error: Py<PyType>,
    python_310: bool,
    line_num: AtomicUsize,
    last_width: AtomicUsize,
    dict_cache: DictHeaderCache,
    wide_cache: std::sync::Mutex<WideCache>,
}

impl CsvReader {
    pub(crate) fn line_num(&self) -> usize {
        self.line_num.load(Ordering::Relaxed)
    }

    #[cold]
    fn csv_error(&self, py: Python<'_>, msg: &str) -> PyErr {
        PyErr::from_type(self.error.bind(py).clone(), (msg.to_owned(),))
    }

    #[inline]
    fn check(&self, py: Python<'_>, size: usize, added: usize, limit: isize) -> PyResult<()> {
        // A negative limit still permits empty fields. Lowering the limit between
        // physical lines only fails when a further character is actually added.
        if added != 0 && size + added > limit.max(0) as usize {
            return Err(self.csv_error(py, &format!("field larger than field limit ({limit})")));
        }
        Ok(())
    }

    fn end_line<T: CodeUnit>(&self, py: Python<'_>, remainder: &[T]) -> PyResult<()> {
        if remainder.iter().any(|&c| !matches!(c.into(), 10 | 13)) {
            let message = if self.python_310 {
                "new-line character seen in unquoted field - do you need to open the file in universal-newline mode?"
            } else {
                "new-line character seen in unquoted field - do you need to open the file with newline=''?"
            };
            return Err(self.csv_error(py, message));
        }
        Ok(())
    }

    #[inline]
    fn scan<T: CodeUnit>(
        &self,
        py: Python<'_>,
        record: &mut Record,
        chars: &[T],
        ascii: bool,
        limit: isize,
        mut cache: Option<&mut WideCache>,
    ) -> PyResult<()> {
        if !record.open_quote {
            match chars.first().map(|c| (*c).into()) {
                None => return Ok(()),
                Some(10 | 13) => return self.end_line(py, chars),
                _ => {}
            }
        }

        let mut i = 0;
        'field: loop {
            let field_start = i;
            let col = record.fields.items.len();
            let slot = if T::KIND != 1
                && !record.open_quote
                && let Some(cache) = cache.as_mut()
            {
                match cache.probe(py, col, &chars[i..], self.delimiter, limit) {
                    Probe::Hit(len, value) => {
                        record.fields.push(value);
                        i += len;
                        if i == chars.len() {
                            return Ok(());
                        }
                        if chars[i].into() != u32::from(self.delimiter) {
                            return self.end_line(py, &chars[i..]);
                        }
                        i += 1;
                        continue;
                    }
                    Probe::Vacant(slot) => Some(slot),
                    Probe::Skip => None,
                }
            } else {
                None
            };
            let start_quoted = chars.get(i).is_some_and(|&c| c.into() == 34);
            if record.open_quote || start_quoted {
                if !record.open_quote {
                    i += 1;
                }
                loop {
                    let start = i;
                    let end = i + T::find(&chars[i..], b'"');
                    let span = &chars[i..end];
                    self.check(py, record.joined.len(), span.len(), limit)?;
                    if end == chars.len() {
                        record.append(span, ascii);
                        record.open_quote = true;
                        return Ok(());
                    }
                    i = end + 1;
                    record.open_quote = false;
                    match chars.get(i).map(|c| (*c).into()) {
                        Some(34) => {
                            self.check(py, record.joined.len() + span.len(), 1, limit)?;
                            // Keep the first quote of a doubled pair with its
                            // preceding span, including when the span is empty.
                            record.append(&chars[start..i], ascii);
                            i += 1;
                        }
                        Some(c) if c != u32::from(self.delimiter) && !matches!(c, 10 | 13) => {
                            // Non-strict _csv resumes an ordinary unquoted field
                            // when a closing quote is followed by additional text.
                            record.append(span, ascii);
                            break;
                        }
                        _ => {
                            record.finish(py, span, ascii)?;
                            if let Some(slot) = slot {
                                cache.as_mut().unwrap().remember(
                                    py,
                                    slot,
                                    col,
                                    &chars[field_start..i],
                                    record.fields.items[col],
                                );
                            }
                            if i == chars.len() {
                                return Ok(());
                            }
                            if chars[i].into() != u32::from(self.delimiter) {
                                return self.end_line(py, &chars[i..]);
                            }
                            i += 1;
                            continue 'field;
                        }
                    }
                }
            }

            let end = i + T::boundary(&chars[i..], self.delimiter);
            let span = &chars[i..end];
            self.check(py, record.joined.len(), span.len(), limit)?;
            record.finish(py, span, ascii)?;
            if let Some(slot) = slot {
                cache.as_mut().unwrap().remember(
                    py,
                    slot,
                    col,
                    &chars[field_start..end],
                    record.fields.items[col],
                );
            }
            if end == chars.len() {
                return Ok(());
            }
            if chars[end].into() != u32::from(self.delimiter) {
                return self.end_line(py, &chars[end..]);
            }
            i = end + 1;
        }
    }

    #[inline]
    fn physical<T: CodeUnit>(
        &self,
        py: Python<'_>,
        record: &mut Record,
        chars: &[T],
        ascii: bool,
        limit: isize,
    ) -> PyResult<()> {
        if self.python_310 {
            let nul = T::find(chars, 0);
            if nul != chars.len() {
                // An earlier overflow or unexpected newline takes precedence.
                self.scan(py, record, &chars[..nul], ascii, limit, None)?;
                return Err(self.csv_error(py, "line contains NUL"));
            }
        }
        let mut cache = if T::KIND != 1 && chars.len() >= 64 && !record.open_quote {
            self.wide_cache.try_lock().ok()
        } else {
            None
        };
        self.scan(py, record, chars, ascii, limit, cache.as_deref_mut())
    }

    pub(crate) fn next_record<'py>(
        &self,
        py: Python<'py>,
        owner: Option<DictOwner<'_, 'py>>,
    ) -> PyResult<Option<Py<PyAny>>> {
        if let Some(file) = &self.file {
            let delegated = file.offset.get().is_some() || file.changed(py)?;
            if delegated {
                let base = *file.offset.get_or_init(|| self.line_num());
                let result = file.next(py);
                self.line_num
                    .store(file.line_num(py, base)?, Ordering::Relaxed);
                return result;
            }
        }
        let mut partial: Option<Record> = None;
        let is_verified_file = self.file.is_some();
        let mut cached_limit: Option<isize> = None;
        loop {
            let Some(next_line) = (unsafe { (*ffi::Py_TYPE(self.lines.as_ptr())).tp_iternext })
            else {
                return Err(pyo3::exceptions::PyTypeError::new_err(
                    "expected an iterator",
                ));
            };
            let item = unsafe { next_line(self.lines.as_ptr()) };
            // An I/O callback installed while this call was blocked can
            // enter the delegated reader. Its record supersedes our partial row.
            let superseded = self
                .file
                .as_ref()
                .is_some_and(|file| file.offset.get().is_some());
            if item.is_null() {
                if unsafe { ffi::PyErr_ExceptionMatches(ffi::PyExc_StopIteration) } != 0 {
                    unsafe { ffi::PyErr_Clear() };
                } else if let Some(err) = PyErr::take(py) {
                    return Err(err);
                }
                let Some(record) = &mut partial else {
                    return Ok(None);
                };
                if superseded {
                    return Ok(None);
                }
                record.finish::<u32>(py, &[], false)?;
                break;
            }
            // Own the physical line while borrowing its PEP 393 storage. This
            // works for str subclasses and preserves lone surrogates.
            let item = unsafe { Bound::<PyAny>::from_owned_ptr(py, item) };
            if superseded {
                return Err(self.csv_error(py, "iterator has already advanced the reader"));
            }
            unsafe {
                let obj = item.as_ptr();
                if ffi::PyUnicode_Check(obj) == 0 {
                    ffi::PyErr_Format(
                        self.error.as_ptr(),
                        c"iterator should return strings, not %.200s (the file should be opened in text mode)".as_ptr(),
                        (*ffi::Py_TYPE(obj)).tp_name,
                    );
                    return Err(PyErr::fetch(py));
                }
                if ffi::PyUnicode_READY(obj) != 0 {
                    return Err(PyErr::fetch(py));
                }
                self.line_num.fetch_add(1, Ordering::Relaxed);
                let limit = if let Some(limit) = cached_limit {
                    limit
                } else {
                    let result = ffi::PyObject_CallNoArgs(self.field_size_limit.as_ptr());
                    if result.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    let limit = ffi::PyLong_AsSsize_t(result);
                    ffi::Py_DECREF(result);
                    if limit == -1 && !ffi::PyErr_Occurred().is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    if is_verified_file {
                        cached_limit = Some(limit);
                    }
                    limit
                };
                let len = ffi::PyUnicode_GET_LENGTH(obj) as usize;
                let ptr = ffi::PyUnicode_DATA(obj);
                macro_rules! chars {
                    ($unit:ty) => {
                        std::slice::from_raw_parts(ptr.cast::<$unit>(), len)
                    };
                }
                // Compact ASCII data follows PyASCIIObject immediately. This
                // identity distinguishes it from both wider compact strings
                // and separately allocated noncompact data.
                let ascii = ptr == obj.cast::<ffi::PyASCIIObject>().add(1).cast();
                let kind = if ascii {
                    ffi::PyUnicode_1BYTE_KIND
                } else {
                    ffi::PyUnicode_KIND(obj)
                };
                if kind == ffi::PyUnicode_1BYTE_KIND && partial.is_none() {
                    if let Some(row) =
                        canonical::parse(self, py, chars!(u8), limit, ascii, owner, &mut partial)?
                    {
                        return Ok(Some(row));
                    }
                    if partial.is_some() {
                        continue;
                    }
                }
                let record = partial.get_or_insert_with(Record::new);
                if record.fields.items.capacity() == 0 {
                    record
                        .fields
                        .items
                        .reserve(self.last_width.load(Ordering::Relaxed));
                }
                match kind {
                    ffi::PyUnicode_1BYTE_KIND => {
                        self.physical(py, record, chars!(u8), ascii, limit)?
                    }
                    ffi::PyUnicode_2BYTE_KIND => {
                        self.physical(py, record, chars!(u16), false, limit)?
                    }
                    _ => self.physical(py, record, chars!(u32), false, limit)?,
                }
                if !record.open_quote {
                    break;
                }
            }
        }
        let mut record = partial.unwrap();
        self.last_width
            .store(record.fields.items.len().min(256), Ordering::Relaxed);
        if let Some(owner) = owner
            && let Some(dict) = map_fields(py, owner, &mut record.fields, &self.dict_cache)?
        {
            return Ok(Some(dict));
        }
        unsafe { record.fields.drain_to_py_list(py).map(Some) }
    }
}

#[pymethods]
impl CsvReader {
    #[new]
    #[pyo3(signature = (lines, dialect, delimiter, field_size_limit, error, python_310, file=None))]
    fn new(
        lines: Py<PyIterator>,
        dialect: Py<PyAny>,
        delimiter: u8,
        field_size_limit: Py<PyAny>,
        error: Py<PyType>,
        python_310: bool,
        file: Option<FileGuard>,
    ) -> Self {
        Self {
            lines,
            file: file.map(FileHooks::new),
            dialect,
            delimiter,
            field_size_limit,
            error,
            python_310,
            line_num: AtomicUsize::new(0),
            last_width: AtomicUsize::new(12),
            dict_cache: DictHeaderCache::default(),
            wide_cache: std::sync::Mutex::default(),
        }
    }

    fn __iter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    fn __next__(slf: &Bound<'_, Self>) -> PyResult<Option<Py<PyAny>>> {
        slf.get().next_record(slf.py(), None)
    }

    #[getter(line_num)]
    fn get_line_num(&self, py: Python<'_>) -> PyResult<usize> {
        if let Some(file) = &self.file
            && let Some(&base) = file.offset.get()
        {
            return file.line_num(py, base);
        }
        Ok(self.line_num())
    }

    fn __traverse__(&self, visit: PyVisit<'_>) -> Result<(), PyTraverseError> {
        if let Some(file) = &self.file {
            file.traverse(&visit)?;
        }
        visit.call(&self.lines)?;
        visit.call(&self.dialect)?;
        visit.call(&self.field_size_limit)?;
        visit.call(&self.error)
    }
}
