use super::MinimalWriter;
use pyo3::{ffi, prelude::*};
use std::ffi::{CStr, c_void};

#[repr(C)]
struct Header {
    _object: ffi::PyObject,
    _buffer: *mut u32,
    position: isize,
    size: isize,
}

// Include/cpython/unicodeobject.h and Modules/_io/stringio.c, CPython 3.14.
// Earlier versions embed the writer. The 3.14 pointer layout is used only
// for a temporary min_length hint on authenticated release builds.
#[repr(C)]
struct UnicodeWriter {
    buffer: *mut ffi::PyObject,
    _data: *mut c_void,
    _kind: i32,
    _maxchar: u32,
    capacity: isize,
    position: isize,
    min_length: isize,
}

#[repr(C)]
struct Accumulator {
    header: Header,
    _capacity: usize,
    state: i32,
    writer: *mut UnicodeWriter,
    ok: u8,
    closed: u8,
    _read_universal: u8,
    _read_translate: u8,
    decoder: *mut c_void,
    _read_nl: *mut c_void,
    write_nl: *mut c_void,
    _tail: [*mut c_void; 3],
}

pub(super) struct Target<'a> {
    write: &'a Py<PyAny>,
    header: *mut Header,
    hint: usize,
    first_separate: bool,
}

impl<'a> Target<'a> {
    pub(super) fn new(py: Python<'_>, writer: &'a MinimalWriter) -> Option<Self> {
        if writer.quote_strings.is_some()
            || writer.lf
            || !writer.delimiter.is_ascii()
            || !writer.ascii_flags
            || !super::dict::dense::supported(py)
            || !Self::authentic(&writer.write, py)
        {
            return None;
        }
        let header = unsafe {
            (*writer.write.as_ptr().cast::<ffi::PyCFunctionObject>())
                .m_self
                .cast()
        };
        let mut target = Self {
            write: &writer.write,
            header,
            hint: 0,
            first_separate: false,
        };
        target.refresh_decoder().then_some(target)
    }

    fn authentic(write: &Py<PyAny>, py: Python<'_>) -> bool {
        unsafe {
            if ffi::PyCFunction_Check(write.as_ptr()) == 0 {
                return false;
            }
            let method = &*write.as_ptr().cast::<ffi::PyCFunctionObject>();
            if method.m_self.is_null() {
                return false;
            }
            let class = ffi::Py_TYPE(method.m_self);
            if ffi::PyType_GetFlags(class) & ffi::Py_TPFLAGS_IMMUTABLETYPE == 0
                || CStr::from_ptr((*class).tp_name) != c"_io.StringIO"
            {
                return false;
            }

            // Ask the exact C type for its defining module. Python subclasses,
            // rebound instance methods and replacements in sys.modules cannot
            // establish this link to the built-in _io implementation.
            let module = ffi::PyType_GetModule(class);
            if module.is_null() {
                ffi::PyErr_Clear();
                return false;
            }
            if ffi::PyModule_CheckExact(module) == 0 {
                return false;
            }
            let definition = ffi::PyModule_GetDef(module);
            if definition.is_null() || CStr::from_ptr((*definition).m_name) != c"io" {
                return false;
            }
            // The module namespace is mutable. Compare key identities to avoid
            // invoking equality on a user-supplied dictionary key.
            let name = pyo3::intern!(py, "StringIO").as_ptr();
            let attrs = ffi::PyModule_GetDict(module);
            let mut pos = 0;
            let mut key = std::ptr::null_mut();
            let mut value = std::ptr::null_mut();
            loop {
                if ffi::PyDict_Next(attrs, &mut pos, &mut key, &mut value) == 0 {
                    return false;
                }
                if key == name {
                    if value != class.cast() {
                        return false;
                    }
                    break;
                }
            }
            let expected =
                ffi::PyDict_GetItem((*class).tp_dict, pyo3::intern!(py, "write").as_ptr());
            if expected.is_null() || ffi::Py_TYPE(expected) != &raw mut ffi::PyMethodDescr_Type {
                return false;
            }
            method.m_ml == (*expected.cast::<ffi::PyMethodDescrObject>()).d_method
        }
    }

    // gc.get_referents exposes StringIO's decoder. Its public __init__ can
    // install a Python codec even on an otherwise exact, builtin StringIO.
    pub(super) fn refresh_decoder(&mut self) -> bool {
        struct State {
            sink: *mut ffi::PyObject,
            has_decoder: bool,
        }

        unsafe extern "C" fn visit_codec(item: *mut ffi::PyObject, arg: *mut c_void) -> i32 {
            // CPython 3.12–3.14 textio.c visits type, wrapped decoder, errors
            // in that order. A trailing errors=None must never authenticate a codec.
            let expected_type = unsafe { &mut *arg.cast::<*mut ffi::PyObject>() };
            if !expected_type.is_null() {
                let matches = item == *expected_type;
                *expected_type = std::ptr::null_mut();
                return i32::from(!matches);
            }
            if item == unsafe { ffi::Py_None() } {
                2
            } else {
                1
            }
        }

        unsafe extern "C" fn visit_sink(item: *mut ffi::PyObject, arg: *mut c_void) -> i32 {
            unsafe {
                let state = &mut *arg.cast::<State>();
                let sink_type = ffi::Py_TYPE(state.sink);
                if item == sink_type.cast()
                    || ffi::PyUnicode_CheckExact(item) != 0
                    || ffi::PyDict_CheckExact(item) != 0
                {
                    return 0;
                }
                let ty = ffi::Py_TYPE(item);
                if ffi::PyType_GetFlags(ty) & ffi::Py_TPFLAGS_IMMUTABLETYPE == 0
                    || CStr::from_ptr((*ty).tp_name) != c"_io.IncrementalNewlineDecoder"
                {
                    return 1;
                }
                let module = ffi::PyType_GetModule(ty);
                if module.is_null() {
                    ffi::PyErr_Clear();
                    return 1;
                }
                if module != ffi::PyType_GetModule(sink_type) {
                    return 1;
                }
                let Some(traverse) = (*ty).tp_traverse else {
                    return 1;
                };
                let mut expected_type = ty.cast::<ffi::PyObject>();
                if traverse(item, visit_codec, (&raw mut expected_type).cast()) != 2 {
                    return 1;
                }
                state.has_decoder = true;
                0
            }
        }

        unsafe {
            let sink = self.header.cast::<ffi::PyObject>();
            let Some(traverse) = (*ffi::Py_TYPE(sink)).tp_traverse else {
                return false;
            };
            let mut state = State {
                sink,
                has_decoder: false,
            };
            if traverse(sink, visit_sink, (&raw mut state).cast()) != 0 {
                return false;
            }
            self.first_separate = state.has_decoder;
            true
        }
    }

    pub(super) fn suggest_size(&mut self, size: usize) {
        // A small margin absorbs variable widths after the first block.
        self.hint = size.saturating_add(size / 8).min(32 * 1024 * 1024);
    }

    // Set a reserve hint for exactly one built-in write. CPython performs
    // its ordinary allocation and leaves all logical state unchanged if it
    // fails. Restore the old hint before any record-boundary replay.
    fn hinted_writer(
        &mut self,
        py: Python<'_>,
        first_write: usize,
    ) -> Option<(*mut UnicodeWriter, isize)> {
        let hint = std::mem::take(&mut self.hint);
        if hint < 1024 * 1024 {
            return None;
        }
        let v = py.version_info();
        if !(v.minor == 14 || v.minor == 15) || v.patch > 10 || v.suffix.is_some() {
            return None;
        }
        unsafe {
            let s = self.header.cast::<Accumulator>();
            let ty = (*self.header.cast::<ffi::PyObject>()).ob_type;
            if (*ty).tp_basicsize as usize != size_of::<Accumulator>()
                || (*s).ok == 0
                || (*s).closed != 0
                || !(*s).decoder.is_null()
                || !(*s).write_nl.is_null()
                || (*s).state != 2
                || (*s).header.position != (*s).header.size
                || !(0..=4096).contains(&(*s).header.position)
            {
                return None;
            }
            let w = (*s).writer;
            if w.is_null()
                || (*w).position != (*s).header.position
                || (*w).capacity - (*w).position >= first_write as isize
            {
                return None;
            }
            let buffer = (*w).buffer;
            if !buffer.is_null() {
                let ascii = buffer.cast::<ffi::PyASCIIObject>();
                if (*buffer).ob_type != &raw mut ffi::PyUnicode_Type
                    || (&raw const (*ascii).state).cast::<u8>().read() & 0x60 != 0x60
                {
                    return None;
                }
            }
            let old = (*w).min_length;
            (*w).min_length = old.max((*w).position + hint as isize);
            Some((w, old))
        }
    }

    fn write_text(&mut self, py: Python<'_>, bytes: &[u8]) -> PyResult<()> {
        let raw = unsafe { crate::py_util::new_compact_ascii_str(py, bytes)? };
        let text = unsafe { Bound::<PyAny>::from_owned_ptr(py, raw) };
        let Some((writer, old)) = self.hinted_writer(py, bytes.len()) else {
            return self.write.call1(py, (text,)).map(drop);
        };
        let before = unsafe { (*self.header).position };
        let result = self.write.call1(py, (&text,));
        unsafe {
            let sink = self.header.cast::<Accumulator>();
            if (*sink).writer == writer {
                (*writer).min_length = old;
            }
        }
        // A speculative allocation can fail even when this write fits.
        if let Err(error) = &result
            && error.is_instance_of::<pyo3::exceptions::PyMemoryError>(py)
            && unsafe { (*self.header).position } == before
        {
            return self.write.call1(py, (text,)).map(drop);
        }
        result.map(drop)
    }

    fn write_rows(&mut self, py: Python<'_>, group: &[u8]) -> PyResult<()> {
        for row in group.split_inclusive(|&c| c == b'\n') {
            self.write_text(py, row)?;
        }
        Ok(())
    }

    fn write_group(&mut self, py: Python<'_>, group: &[u8], ends_long: bool) -> PyResult<()> {
        let before = unsafe { (*self.header).position };
        let Err(error) = self.write_text(py, group) else {
            return Ok(());
        };
        if !error.is_instance_of::<pyo3::exceptions::PyMemoryError>(py)
            && !error.is_instance_of::<pyo3::exceptions::PyOverflowError>(py)
        {
            return Err(error);
        }
        if unsafe { (*self.header).position } != before {
            // The write committed before allocation of its return integer.
            // Individual lengths through 256 use CPython's cached integers.
            return if ends_long { Err(error) } else { Ok(()) };
        }
        if !group[..group.len() - 1].contains(&b'\n') {
            return Err(error);
        }
        self.write_rows(py, group)
    }

    pub(super) fn write_batch(
        &mut self,
        py: Python<'_>,
        bytes: &[u8],
        all_short: bool,
    ) -> PyResult<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        let mut bytes = bytes;
        if std::mem::take(&mut self.first_separate) {
            // A caller can leave a pending CR with decoder.setstate(). The
            // original first write must consume it (or fail) at its row boundary.
            let end = memchr::memchr(b'\n', bytes).unwrap() + 1;
            self.write_text(py, &bytes[..end])?;
            bytes = &bytes[end..];
            if bytes.is_empty() {
                return Ok(());
            }
        }
        if unsafe { (*self.header).position != (*self.header).size } {
            // Realizing an accumulator after a seek can change its state
            // before a failing allocation. Preserve the original call boundary.
            return self.write_rows(py, bytes);
        }
        if all_short {
            return self.write_group(py, bytes, false);
        }
        let mut group_start = 0;
        let mut row_start = 0;
        for newline in memchr::memchr_iter(b'\n', bytes) {
            let end = newline + 1;
            if end - row_start > 256 {
                self.write_group(py, &bytes[group_start..end], true)?;
                group_start = end;
            }
            row_start = end;
        }
        if group_start < bytes.len() {
            self.write_group(py, &bytes[group_start..], false)?;
        }
        Ok(())
    }

    pub(super) fn flush(&mut self, py: Python<'_>, bytes: &mut Vec<u8>) -> PyResult<()> {
        self.write_batch(py, bytes, false)?;
        bytes.clear();
        Ok(())
    }
}
