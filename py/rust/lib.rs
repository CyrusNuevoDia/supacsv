pub mod core;
mod py_csv_dict;
mod py_csv_reader;
mod py_encode;
mod py_parse;
mod py_stream;
mod py_util;
mod py_writer;

use pyo3::prelude::*;

#[pymodule(gil_used = false)]
fn _core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<py_csv_reader::CsvReader>()?;
    m.add_class::<py_csv_dict::DictReaderMethods>()?;
    m.add_function(wrap_pyfunction!(py_writer::default_writer, m)?)?;
    m.add_class::<py_writer::MinimalWriter>()?;
    m.add_class::<py_writer::dict::DictWriterDispatch>()?;

    m.add_function(wrap_pyfunction!(py_parse::parse_bytes, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::parse_str, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::parse_path, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::detect_delimiter_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::detect_newline_py, m)?)?;

    m.add_function(wrap_pyfunction!(py_encode::stringify_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_encode::bytes_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_encode::encode_batch_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_encode::dump_path_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_encode::dump_stream_path_py, m)?)?;
    m.add_class::<py_encode::StreamEncoder>()?;

    m.add_function(wrap_pyfunction!(py_stream::create_stream_reader, m)?)?;
    m.add_function(wrap_pyfunction!(py_stream::create_async_stream_feed, m)?)?;
    m.add_class::<py_stream::StreamReader>()?;
    m.add_class::<py_stream::AsyncStreamFeed>()?;
    Ok(())
}
