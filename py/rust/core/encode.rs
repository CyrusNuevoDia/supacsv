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
pub fn write_f64(out: &mut Vec<u8>, v: f64, buf: &mut ryu::Buffer) {
    if v.is_nan() {
        out.extend_from_slice(b"NaN");
    } else if v.is_infinite() {
        if v.is_sign_negative() {
            out.extend_from_slice(b"-Infinity");
        } else {
            out.extend_from_slice(b"Infinity");
        }
    } else if v == 0.0 {
        out.extend_from_slice(b"0.0");
    } else {
        out.extend_from_slice(buf.format_finite(v).as_bytes());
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
    start: usize,
    end: usize,
}

pub struct FloatEncoder {
    buffer: ryu::Buffer,
    cache: Vec<CachedFloat>,
    consecutive_misses: usize,
}

impl FloatEncoder {
    pub fn new(row_count: usize) -> Self {
        Self {
            cache: Vec::new(),
            buffer: ryu::Buffer::new(),
            consecutive_misses: if row_count >= MISS_LIMIT {
                0
            } else {
                MISS_LIMIT
            },
        }
    }

    #[inline]
    pub fn write(&mut self, out: &mut Vec<u8>, v: f64) {
        if self.consecutive_misses == MISS_LIMIT {
            write_f64(out, v, &mut self.buffer);
            return;
        }
        if self.cache.is_empty() {
            self.cache.resize(FLOAT_CACHE_SIZE, CachedFloat::default());
        }

        let bits = v.to_bits();
        let mixed = (bits ^ (bits >> 32)).wrapping_mul(0x9e3779b97f4a7c15);
        let index = (mixed >> (64 - FLOAT_CACHE_SIZE.trailing_zeros())) as usize;
        let slot = &mut self.cache[index];
        // An empty slot has end == 0. Every spelling occupies at least one byte,
        // and its offsets stay valid across reallocations of the append-only output.
        if slot.bits == bits && slot.end != 0 {
            self.consecutive_misses = 0;
            out.extend_from_within(slot.start..slot.end);
        } else {
            let start = out.len();
            if !write_hundredths(out, v) {
                write_f64(out, v, &mut self.buffer);
            }
            *slot = CachedFloat {
                bits,
                start,
                end: out.len(),
            };
            self.consecutive_misses += 1;
        }
    }
}

#[cfg(test)]
#[test]
fn hundredths_match_ryu_across_boundaries() {
    let mut out = Vec::new();
    let mut reference = ryu::Buffer::new();
    for base in [0, 1_000, 10_000, 1_000_000, 99_999_000] {
        for offset in 0..=1_000 {
            let value = f64::from(base + offset) / 100.0;
            if (0.01..=1_000_000.0).contains(&value) {
                out.clear();
                assert!(write_hundredths(&mut out, value));
                assert_eq!(out.as_slice(), reference.format_finite(value).as_bytes());
                for neighbor in [value.next_down(), value.next_up()] {
                    assert!(!write_hundredths(&mut out, neighbor));
                }
            }
        }
    }
}

#[cfg(test)]
#[test]
fn cached_floats_match_plain_formatting_across_collisions_and_buffer_growth() {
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
        encoder.write(&mut actual, value);
        expected.clear();
        write_f64(&mut expected, value, &mut ryu::Buffer::new());
        assert_eq!(&actual[start..], expected.as_slice());
        actual.extend_from_slice(b",");
    }
}

#[inline]
pub fn write_header_row(out: &mut Vec<u8>, headers: &[&[u8]], delim: &[u8]) {
    for (i, h) in headers.iter().enumerate() {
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
