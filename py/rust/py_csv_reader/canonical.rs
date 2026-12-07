//! Parse a complete physical item whose quotes only enclose entire fields.
//! Store one separator mask per 64 characters so the output list is allocated
//! at its actual width, including on ragged input.

use pyo3::ffi;
use pyo3::prelude::*;

use super::{CodeUnit, CsvReader, Record};
#[cfg(all(
    target_arch = "aarch64",
    target_feature = "neon",
    target_endian = "little"
))]
#[inline]
fn pack_byte_mask(matches: [std::arch::aarch64::uint8x16_t; 4]) -> u64 {
    use std::arch::aarch64::*;
    unsafe {
        let weights = vld1q_u8([1, 2, 4, 8, 16, 32, 64, 128, 1, 2, 4, 8, 16, 32, 64, 128].as_ptr());
        let [a, b, c, d] = matches.map(|m| vandq_u8(m, weights));
        let pairs = vpaddq_u8(vpaddq_u8(a, b), vpaddq_u8(c, d));
        vget_lane_u64::<0>(vreinterpret_u64_u8(vpadd_u8(
            vget_low_u8(pairs),
            vget_high_u8(pairs),
        )))
    }
}

use crate::py_csv_dict::{DictOwner, RegularDictRow, map_fields};
use crate::py_util::OwnedPyVec;

const MAX_BLOCKS: usize = 64;

#[cfg(not(all(
    target_arch = "aarch64",
    target_feature = "neon",
    target_endian = "little"
)))]
use portable_masks as masks;

#[cfg(any(
    test,
    not(all(
        target_arch = "aarch64",
        target_feature = "neon",
        target_endian = "little"
    ))
))]
#[inline]
fn portable_masks(
    chars: &[u8],
    base: usize,
    delimiter: u8,
    python_310: bool,
) -> Option<(u64, u64)> {
    let window = &chars[base..chars.len().min(base + 64)];
    if memchr::memchr2(b'\r', b'\n', window).is_some()
        || (python_310 && memchr::memchr(0, window).is_some())
    {
        return None;
    }
    let mut quotes = 0;
    let mut ends = 0;
    for i in memchr::memchr2_iter(b'"', delimiter, window) {
        if window[i] == delimiter {
            ends |= 1 << i;
        } else {
            quotes |= 1 << i;
        }
    }
    Some((quotes, ends))
}

#[cfg(all(
    target_arch = "aarch64",
    target_feature = "neon",
    target_endian = "little"
))]
#[inline]
fn masks(chars: &[u8], base: usize, delimiter: u8, python_310: bool) -> Option<(u64, u64)> {
    use std::arch::aarch64::*;
    let mut padded = [0xff; 64];
    let (block, shift) = if let Some(block) = chars[base..].first_chunk::<64>() {
        (block, 0)
    } else if let Some(block) = chars.last_chunk::<64>() {
        (block, 64 - (chars.len() - base))
    } else {
        padded[..chars.len()].copy_from_slice(chars);
        (&padded, 0)
    };
    unsafe {
        let words: [_; 4] = std::array::from_fn(|i| vld1q_u8(block.as_ptr().add(i * 16)));
        // A printable window cannot contain CR, LF or legacy NUL. Use the
        // same register loads as delimiter detection to establish that proof.
        let minimum = vminvq_u8(vminq_u8(
            vminq_u8(words[0], words[1]),
            vminq_u8(words[2], words[3]),
        ));
        if minimum <= b'\r'
            && (memchr::memchr2(b'\r', b'\n', block).is_some() || (python_310 && minimum == 0))
        {
            return None;
        }
        let quotes = pack_byte_mask(words.map(|v| vceqq_u8(v, vdupq_n_u8(b'"'))));
        let ends = pack_byte_mask(words.map(|v| vceqq_u8(v, vdupq_n_u8(delimiter))));
        Some((quotes >> shift, ends >> shift))
    }
}

pub(super) fn parse<'py>(
    reader: &CsvReader,
    py: Python<'py>,
    line: &[u8],
    limit: isize,
    ascii: bool,
    owner: Option<DictOwner<'_, 'py>>,
    partial: &mut Option<Record>,
) -> PyResult<Option<Py<PyAny>>> {
    let chars = line.strip_suffix(b"\n").unwrap_or(line);
    let chars = chars.strip_suffix(b"\r").unwrap_or(chars);
    if chars.is_empty() || chars.len() > limit.max(0) as usize || chars.len() > 64 * MAX_BLOCKS {
        return Ok(None);
    }
    let delimiter = reader.delimiter;
    let blocks = chars.len().div_ceil(64);
    let mut separators = [0u64; MAX_BLOCKS];
    let mut count = 1;
    let mut quoted = false;
    for (i, ends) in separators[..blocks].iter_mut().enumerate() {
        let base = i * 64;
        let Some((quotes, raw)) = masks(chars, base, delimiter, reader.python_310) else {
            return Ok(None);
        };
        let mut inside = quotes;
        if quotes != 0 {
            inside ^= inside << 1;
            inside ^= inside << 2;
            inside ^= inside << 4;
            inside ^= inside << 8;
            inside ^= inside << 16;
            inside ^= inside << 32;
        }
        if quoted {
            inside = !inside;
        }
        if quotes != 0 {
            let previous = u64::from(base == 0 || chars[base - 1] == delimiter);
            let len = (chars.len() - base).min(64);
            let next = u64::from(chars.get(base + len).is_none_or(|&c| c == delimiter));
            let open = quotes & inside;
            let close = quotes & !inside;
            if open & !((raw << 1) | previous) != 0
                || close & !((raw >> 1) | (next << (len - 1))) != 0
            {
                return Ok(None);
            }
        }
        let mask = raw & !inside;
        *ends = mask;
        count += mask.count_ones() as usize;
        quoted = (inside as i64) < 0;
    }
    let ends = &separators[..blocks];
    if quoted {
        if line.len() > limit.max(0) as usize {
            return Ok(None);
        }
        // Separators after the opening quote were masked out. Keep the
        // completed prefix and append the original line ending to the open
        // field so the next iterator item resumes it without rescanning.
        let record = partial.get_or_insert_with(Record::new);
        record.fields.items.reserve(count);
        let start = read_fields::<false>(chars, ends, |_, raw| {
            record.fields.push(u8::string(py, raw, ascii)?);
            Ok(())
        })?;
        record.append(&line[start + 1..], ascii);
        record.open_quote = true;
        return Ok(None);
    }
    if let Some(owner) = owner {
        if let Some(row) = RegularDictRow::new(py, owner, &reader.dict_cache, count)? {
            if row.skip_empty {
                read_dict_fields::<true>(py, chars, ascii, ends, &row)?;
            } else {
                read_dict_fields::<false>(py, chars, ascii, ends, &row)?;
            }
            return Ok(Some(row.finish()));
        }
        let mut fields = OwnedPyVec::with_capacity(count);
        read_fields::<true>(chars, ends, |_, raw| {
            fields.push(u8::string(py, raw, ascii)?);
            Ok(())
        })?;
        if let Some(dict) = map_fields(py, owner, &mut fields, &reader.dict_cache)? {
            return Ok(Some(dict));
        }
        return unsafe { fields.drain_to_py_list(py).map(Some) };
    }
    let list = unsafe { Bound::<PyAny>::from_owned_ptr_or_err(py, ffi::PyList_New(count as _))? };
    // Adjacent delimiter mask bits identify rows that can reuse the empty string.
    if ends.iter().any(|bits| (bits & (bits >> 1)) != 0) {
        let empty = pyo3::intern!(py, "").as_ptr();
        read_fields::<true>(chars, ends, |column, raw| {
            let value = if raw.is_empty() {
                unsafe { ffi::Py_NewRef(empty) }
            } else {
                u8::string(py, raw, ascii)?
            };
            unsafe { ffi::PyList_SET_ITEM(list.as_ptr(), column as _, value) };
            Ok(())
        })?;
        return Ok(Some(list.unbind()));
    }
    read_fields::<true>(chars, ends, |column, raw| {
        let value = u8::string(py, raw, ascii)?;
        unsafe { ffi::PyList_SET_ITEM(list.as_ptr(), column as _, value) };
        Ok(())
    })?;
    Ok(Some(list.unbind()))
}

#[inline]
fn read_dict_fields<const SKIP_EMPTY: bool>(
    py: Python<'_>,
    chars: &[u8],
    ascii: bool,
    ends: &[u64],
    row: &RegularDictRow<'_, '_>,
) -> PyResult<()> {
    read_fields::<true>(chars, ends, |column, raw| {
        if !SKIP_EMPTY || !raw.is_empty() {
            unsafe { row.set_owned(column, u8::string(py, raw, ascii)?)? };
        }
        Ok(())
    })?;
    Ok(())
}

#[inline]
fn read_fields<const COMPLETE: bool>(
    chars: &[u8],
    separators: &[u64],
    mut emit: impl FnMut(usize, &[u8]) -> PyResult<()>,
) -> PyResult<usize> {
    let mut start = 0;
    let mut column = 0;
    let mut field = |end: usize| {
        let trim = usize::from(chars.get(start) == Some(&b'"'));
        emit(column, &chars[start + trim..end - trim])?;
        start = end + 1;
        column += 1;
        Ok::<_, PyErr>(())
    };
    for (i, &bits) in separators.iter().enumerate() {
        let mut bits = bits;
        while bits != 0 {
            field(i * 64 + bits.trailing_zeros() as usize)?;
            bits &= bits - 1;
        }
    }
    if COMPLETE {
        field(chars.len())?;
    }
    Ok(start)
}

#[cfg(test)]
mod tests {
    use super::{masks, portable_masks};

    type ClassifyWindow = fn(&[u8], usize, u8, bool) -> Option<(u64, u64)>;

    #[test]
    fn native_and_portable_masks_agree_for_every_window_tail() {
        for len in 1..=193 {
            for special in [b'x', b'"', b',', 0, b'\t', b'\r', b'\n', 0xff] {
                let mut chars: Vec<u8> = (0..len)
                    .map(|i| match i % 11 {
                        1 | 4 => b'"',
                        5 | 9 => b',',
                        _ => b'x',
                    })
                    .collect();
                chars[len / 2] = special;
                for delimiter in [0, b'\t', b','] {
                    for python_310 in [false, true] {
                        let collect = |classify: ClassifyWindow| {
                            (0..len)
                                .step_by(64)
                                .map(|base| classify(&chars, base, delimiter, python_310))
                                .collect::<Option<Vec<_>>>()
                        };
                        assert_eq!(
                            collect(masks),
                            collect(portable_masks),
                            "len={len}, special={special}, delimiter={delimiter}, python_310={python_310}"
                        );
                    }
                }
            }
        }
    }
}
