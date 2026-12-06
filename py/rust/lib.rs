mod py_csv_dict;
mod py_csv_reader;
mod py_util;
mod py_writer;

use pyo3::prelude::*;

#[pymodule]
fn _core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<py_csv_reader::CsvReader>()?;
    m.add_class::<py_csv_dict::DictReaderMethods>()?;
    m.add_function(wrap_pyfunction!(py_writer::default_writer, m)?)?;
    m.add_class::<py_writer::MinimalWriter>()?;
    m.add_class::<py_writer::dict::DictWriterDispatch>()?;
    Ok(())
}
