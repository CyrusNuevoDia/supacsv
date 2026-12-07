#[cfg(test)]
use std::ffi::{CStr, c_char};
#[cfg(test)]
use std::ptr;

#[cfg(test)]
use pyo3::ffi;
use pyo3::prelude::*;

/// Write a CSV string field enclosed in double quotes, doubling any internal `"` using `memchr` SIMD.
#[inline]
pub fn write_quoted_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    // Short fields are cheaper to escape while copying than to search and copy separately.
    if bytes.len() < 16 {
        let copied = match bytes.len() {
            4..=7 => write_quote_free_words::<4>(out, bytes),
            8..=15 => write_quote_free_words::<8>(out, bytes),
            _ => false,
        };
        if copied {
            return;
        }
        out.reserve(2 + 2 * bytes.len());
        let start = out.len();
        // The reservation covers both quotes and two output bytes for every input byte.
        unsafe {
            let dst = out.as_mut_ptr().add(start);
            dst.write(b'"');
            let mut used = 1;
            for &byte in bytes {
                dst.add(used).write(byte);
                used += 1;
                if byte == b'"' {
                    dst.add(used).write(byte);
                    used += 1;
                }
            }
            dst.add(used).write(b'"');
            out.set_len(start + used + 1);
        }
        return;
    }
    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    if bytes.len() <= 32 && write_short_unescaped(out, bytes) {
        return;
    }
    out.push(b'"');
    let mut start = 0usize;
    while let Some(rel) = memchr::memchr(b'"', &bytes[start..]) {
        let q = start + rel;
        out.extend_from_slice(&bytes[start..q + 1]);
        out.push(b'"');
        start = q + 1;
    }
    out.extend_from_slice(&bytes[start..]);
    out.push(b'"');
}

// Two word loads cover a field up to twice the word width. Keep the loaded
// bytes for the copy, including when the first and last words overlap.
#[inline]
fn write_quote_free_words<const N: usize>(out: &mut Vec<u8>, bytes: &[u8]) -> bool {
    let last = bytes.len() - N;
    let mut first_word = [0u8; 8];
    let mut last_word = [0u8; 8];
    first_word[..N].copy_from_slice(&bytes[..N]);
    last_word[..N].copy_from_slice(&bytes[last..]);
    let has_quote = |word| {
        let x = u64::from_ne_bytes(word) ^ u64::from_ne_bytes([b'"'; 8]);
        x.wrapping_sub(0x0101010101010101) & !x & 0x8080808080808080 != 0
    };
    if has_quote(first_word) || has_quote(last_word) {
        return false;
    }

    let start = out.len();
    out.reserve(bytes.len() + 2);
    // Both stores are within the reservation. Their union initializes the field.
    unsafe {
        let dst = out.as_mut_ptr().add(start);
        dst.write(b'"');
        std::ptr::copy_nonoverlapping(first_word.as_ptr(), dst.add(1), N);
        std::ptr::copy_nonoverlapping(last_word.as_ptr(), dst.add(1 + last), N);
        dst.add(bytes.len() + 1).write(b'"');
        out.set_len(start + bytes.len() + 2);
    }
    true
}

#[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
#[inline]
fn write_short_unescaped(out: &mut Vec<u8>, bytes: &[u8]) -> bool {
    use std::arch::aarch64::{vceqq_u8, vdupq_n_u8, vld1q_u8, vmaxvq_u8, vorrq_u8, vst1q_u8};

    debug_assert!((16..=32).contains(&bytes.len()));
    // The first and last 16-byte blocks cover the entire field and may overlap.
    unsafe {
        let last = bytes.len() - 16;
        let first_block = vld1q_u8(bytes.as_ptr());
        let last_block = vld1q_u8(bytes.as_ptr().add(last));
        let quotes = vdupq_n_u8(b'"');
        if vmaxvq_u8(vorrq_u8(
            vceqq_u8(first_block, quotes),
            vceqq_u8(last_block, quotes),
        )) != 0
        {
            return false;
        }
        out.reserve(bytes.len() + 2);
        let start = out.len();
        let dst = out.as_mut_ptr().add(start);
        dst.write(b'"');
        vst1q_u8(dst.add(1), first_block);
        vst1q_u8(dst.add(1 + last), last_block);
        dst.add(1 + bytes.len()).write(b'"');
        out.set_len(start + bytes.len() + 2);
    }
    true
}

#[inline]
pub fn write_i64(out: &mut Vec<u8>, v: i64, buf: &mut itoa::Buffer) {
    out.extend_from_slice(buf.format(v).as_bytes());
}

#[inline]
pub fn write_f64(_py: Python<'_>, out: &mut Vec<u8>, v: f64) -> PyResult<()> {
    let mut buf = [0u8; 32];
    out.extend_from_slice(crate::core::float_fmt::format_f64_py(v, &mut buf));
    Ok(())
}

#[cfg(test)]
pub(crate) fn write_f64_pyos(py: Python<'_>, out: &mut Vec<u8>, v: f64) -> PyResult<()> {
    if let Some(special) = special_float(v) {
        out.extend_from_slice(special);
        return Ok(());
    }
    let chars = unsafe {
        ffi::PyOS_double_to_string(
            v,
            b'r' as c_char,
            0,
            ffi::Py_DTSF_ADD_DOT_0,
            ptr::null_mut(),
        )
    };
    if chars.is_null() {
        return Err(PyErr::fetch(py));
    }
    let bytes = unsafe { CStr::from_ptr(chars).to_bytes() };
    out.extend_from_slice(bytes);
    unsafe { ffi::PyMem_Free(chars.cast()) };
    Ok(())
}

#[cfg(test)]
#[inline]
fn special_float(v: f64) -> Option<&'static [u8]> {
    if v.is_nan() {
        Some(b"NaN")
    } else if v.is_infinite() {
        if v.is_sign_negative() {
            Some(b"-Infinity")
        } else {
            Some(b"Infinity")
        }
    } else if v == 0.0 {
        Some(b"0.0")
    } else {
        None
    }
}

// At this magnitude consecutive hundredths are much farther apart than one
// floating-point ULP. A successful round trip therefore identifies the unique
// shortest fixed-point decimal, up to a removable trailing fractional zero.
#[inline]
fn write_hundredths(out: &mut Vec<u8>, value: f64) -> bool {
    if !(0.01..=1_000_000.0).contains(&value) {
        return false;
    }
    let scaled = (value * 100.0 + 0.5) as u32;
    if f64::from(scaled) / 100.0 != value {
        return false;
    }
    let fraction = (scaled % 100) as u8;
    let mut integer = itoa::Buffer::new();
    out.extend_from_slice(integer.format(scaled / 100).as_bytes());
    out.push(b'.');
    out.push(b'0' + fraction / 10);
    if !fraction.is_multiple_of(10) {
        out.push(b'0' + fraction % 10);
    }
    true
}

const FLOAT_CACHE_SIZE: usize = 512;
const MISS_LIMIT: usize = 128;

#[derive(Clone, Copy, Default)]
struct CachedFloat {
    bits: u64,
    text: [u8; 32],
    len: u8,
}

pub struct FloatEncoder {
    cache: Vec<CachedFloat>,
    consecutive_misses: usize,
}

impl FloatEncoder {
    pub fn new(row_count: usize) -> Self {
        Self {
            cache: Vec::new(),
            consecutive_misses: if row_count >= MISS_LIMIT {
                0
            } else {
                MISS_LIMIT
            },
        }
    }

    #[inline]
    pub fn write(&mut self, py: Python<'_>, out: &mut Vec<u8>, v: f64) -> PyResult<()> {
        if self.consecutive_misses == MISS_LIMIT {
            return write_f64(py, out, v);
        }
        if self.cache.is_empty() {
            self.cache.resize(FLOAT_CACHE_SIZE, CachedFloat::default());
        }

        let bits = v.to_bits();
        let index = crate::core::float_slot::<FLOAT_CACHE_SIZE>(bits);
        let slot = &mut self.cache[index];
        if slot.len != 0 && slot.bits == bits {
            self.consecutive_misses = 0;
            let len = usize::from(slot.len);
            if len <= 8 {
                // Copy a fixed-size word; only the spelling is part of the result.
                let end = out.len() + len;
                out.extend_from_slice(&slot.text[..8]);
                out.truncate(end);
            } else {
                out.extend_from_slice(&slot.text[..len]);
            }
        } else {
            let start = out.len();
            if !write_hundredths(out, v) {
                write_f64(py, out, v)?;
            }
            let end = out.len();
            let len = end - start;
            if len <= slot.text.len() {
                if len <= 8
                    && let Some(first) = end.checked_sub(8)
                {
                    // The leading bytes may belong to the preceding field.
                    let word = u64::from_le_bytes(out[first..end].try_into().unwrap());
                    slot.text[..8].copy_from_slice(&(word >> ((8 - len) * 8)).to_le_bytes());
                } else {
                    slot.text[..len].copy_from_slice(&out[start..end]);
                }
                slot.bits = bits;
                slot.len = len as u8;
            }
            self.consecutive_misses += 1;
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn cached_float_spelling_survives_output_replacement() {
    Python::initialize();
    Python::attach(|py| {
        let mut encoder = FloatEncoder::new(1024);
        for (value, expected) in [
            (4.25, b"4.25".as_slice()),
            (f64::NEG_INFINITY, b"-Infinity".as_slice()),
            (-f64::MIN_POSITIVE, b"-2.2250738585072014e-308".as_slice()),
        ] {
            let mut first = Vec::new();
            encoder.write(py, &mut first, value).unwrap();
            assert_eq!(first, expected);
            first.clear();
            encoder.write(py, &mut first, value).unwrap();
            assert_eq!(first, expected);
            let mut second = b"x,".to_vec();
            encoder.write(py, &mut second, value).unwrap();
            assert_eq!(&second[2..], expected);
            assert_eq!(encoder.consecutive_misses, 0);
        }
    });
}

#[cfg(test)]
#[test]
fn hundredths_match_pyos_across_boundaries() {
    Python::initialize();
    Python::attach(|py| {
        let mut out = Vec::new();
        let mut reference = Vec::new();
        for base in [0, 1_000, 10_000, 1_000_000, 99_999_000] {
            for offset in 0..=1_000 {
                let value = f64::from(base + offset) / 100.0;
                if (0.01..=1_000_000.0).contains(&value) {
                    out.clear();
                    reference.clear();
                    assert!(write_hundredths(&mut out, value));
                    write_f64(py, &mut reference, value).unwrap();
                    assert_eq!(out, reference);
                    for neighbor in [value.next_down(), value.next_up()] {
                        assert!(!write_hundredths(&mut out, neighbor));
                    }
                }
            }
        }
    });
}

#[cfg(test)]
#[test]
fn cached_floats_match_plain_formatting_across_collisions_and_buffer_growth() {
    Python::initialize();
    Python::attach(|py| {
        let values = [
            0.0,
            -0.0,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NAN,
            f64::MIN_POSITIVE,
            f64::from_bits(1),
            f64::MAX,
            0.01,
            -1.55,
            10.0,
            0.1,
            24.125,
            1.2345678901234567e21,
            -4.2e-12,
        ];
        let mut encoder = FloatEncoder::new(10_000);
        let mut actual = Vec::new();
        let mut expected = Vec::new();
        let mut rng: u64 = 7;
        for i in 0..4096 {
            rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1);
            let candidate = f64::from_bits(rng);
            let value = if i % 3 == 0 {
                candidate
            } else {
                values[i % values.len()]
            };
            let start = actual.len();
            encoder.write(py, &mut actual, value).unwrap();
            expected.clear();
            write_f64(py, &mut expected, value).unwrap();
            assert_eq!(&actual[start..], expected.as_slice());
            actual.extend_from_slice(b",");
        }
    });
}

#[inline]
pub fn write_header_row<'a>(
    out: &mut Vec<u8>,
    headers: impl Iterator<Item = &'a [u8]>,
    delim: &[u8],
) {
    for (i, h) in headers.enumerate() {
        if i > 0 {
            out.extend_from_slice(delim);
        }
        write_quoted_bytes(out, h);
    }
}

#[cfg(test)]
mod tests {
    use super::write_quoted_bytes;

    #[test]
    fn quotes_at_each_field_length_and_position() {
        for len in 0..=40 {
            for quote_pos in 0..=len {
                let mut field = vec![b'x'; len];
                if quote_pos < len {
                    field[quote_pos] = b'"';
                }
                check_field(&field);
            }
            check_field(&vec![b'"'; len]);
        }
    }

    fn check_field(field: &[u8]) {
        let mut actual = b"prefix,".to_vec();
        write_quoted_bytes(&mut actual, field);
        let value = String::from_utf8_lossy(field).replace('"', "\"\"");
        assert_eq!(actual, format!("prefix,\"{value}\"").as_bytes());
    }
}
