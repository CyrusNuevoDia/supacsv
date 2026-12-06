pub mod core;
mod py_encode;
mod py_parse;
mod py_stream;
mod py_util;
mod py_writer;

use pyo3::prelude::*;

#[pymodule]
fn _core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(py_parse::parse_bytes, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::parse_str, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::parse_path, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::detect_delimiter_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::detect_newline_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_stream::create_stream_reader, m)?)?;
    m.add_function(wrap_pyfunction!(py_stream::regular_dict_row, m)?)?;
    m.add_function(wrap_pyfunction!(py_stream::create_async_stream_feed, m)?)?;
    m.add_function(wrap_pyfunction!(py_encode::stringify_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_encode::bytes_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_encode::encode_batch_py, m)?)?;
    m.add_class::<py_stream::StreamReader>()?;
    m.add_class::<py_stream::CsvReader>()?;
    m.add_class::<py_stream::AsyncStreamFeed>()?;
    m.add_class::<py_writer::MinimalWriter>()?;
    Ok(())
}
