/// Write a CSV string field enclosed in double quotes, doubling any internal `"` using `memchr` SIMD.
#[inline]
pub fn write_quoted_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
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

#[inline]
pub fn write_header_row(out: &mut Vec<u8>, headers: &[&[u8]], delim: &[u8]) {
    for (i, h) in headers.iter().enumerate() {
        if i > 0 {
            out.extend_from_slice(delim);
        }
        write_quoted_bytes(out, h);
    }
}
