#[derive(Debug, Clone, Copy, PartialEq)]
pub enum AutoCast<'a> {
    Empty,
    Int(i64),
    BigInt(&'a [u8]),
    Float(f64),
    Bool(bool),
    Str(&'a [u8]),
}

/// First-byte dispatch table: 0 = string, 1 = numeric lead (`0-9`, `+`, `-`, `.`), 2 = bool lead (`t`, `f`).
const CAST_LEAD: [u8; 256] = {
    let mut table = [0u8; 256];
    let mut b = b'0';
    while b <= b'9' {
        table[b as usize] = 1;
        b += 1;
    }
    table[b'+' as usize] = 1;
    table[b'-' as usize] = 1;
    table[b'.' as usize] = 1;
    table[b't' as usize] = 2;
    table[b'f' as usize] = 2;
    table
};

const POW10: [f64; 16] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15,
];

#[inline]
fn cast_number(bytes: &[u8]) -> AutoCast<'_> {
    let negative = bytes[0] == b'-';
    let signed = negative || bytes[0] == b'+';
    let digits = &bytes[usize::from(signed)..];
    let mut n = 0usize;
    let mut value = 0i64;
    while n < digits.len() {
        let d = digits[n].wrapping_sub(b'0');
        if d > 9 {
            break;
        }
        value = value.wrapping_mul(10).wrapping_add(i64::from(d));
        n += 1;
    }
    if n == digits.len() {
        if n == 0 {
            return AutoCast::Str(bytes);
        }
        if n <= 18 {
            return AutoCast::Int(if negative { -value } else { value });
        }
        // Only a sign and decimal digits were consumed, including leading zeros.
        let text = std::str::from_utf8(bytes).expect("validated ASCII integer");
        return match text.parse::<i64>() {
            Ok(i) => AutoCast::Int(i),
            Err(_) => AutoCast::BigInt(bytes),
        };
    }
    match digits[n] {
        b'.' if digits.len() <= 16 => {
            let fraction_start = n + 1;
            n = fraction_start;
            while n < digits.len() {
                let d = digits[n].wrapping_sub(b'0');
                if d > 9 {
                    break;
                }
                value = value * 10 + i64::from(d);
                n += 1;
            }
            if n == digits.len() {
                if digits.len() == 1 {
                    return AutoCast::Str(bytes);
                }
                // At most 15 digits, so both operands are exactly representable.
                // IEEE division rounds the decimal to the same f64 as the full parser.
                let f = value as f64 / POW10[n - fraction_start];
                return AutoCast::Float(if negative && value != 0 { -f } else { f });
            }
            if !matches!(digits[n], b'e' | b'E') {
                return AutoCast::Str(bytes);
            }
        }
        b'.' | b'e' | b'E' => {}
        _ => return AutoCast::Str(bytes),
    }
    match fast_float2::parse::<f64, _>(bytes) {
        Ok(f) if f.is_finite() => AutoCast::Float(if f == 0.0 { 0.0 } else { f }),
        _ => AutoCast::Str(bytes),
    }
}

#[inline(always)]
pub fn autocast_unquoted(bytes: &[u8]) -> AutoCast<'_> {
    if bytes.is_empty() {
        return AutoCast::Empty;
    }
    match CAST_LEAD[bytes[0] as usize] {
        1 => cast_number(bytes),
        2 => {
            if bytes == b"true" {
                AutoCast::Bool(true)
            } else if bytes == b"false" {
                AutoCast::Bool(false)
            } else {
                AutoCast::Str(bytes)
            }
        }
        _ => AutoCast::Str(bytes),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_autocast_edge_cases() {
        assert_eq!(autocast_unquoted(b""), AutoCast::Empty);
        assert_eq!(autocast_unquoted(b"42"), AutoCast::Int(42));
        assert_eq!(autocast_unquoted(b"-7"), AutoCast::Int(-7));
        assert_eq!(autocast_unquoted(b"-0"), AutoCast::Int(0));
        assert_eq!(
            autocast_unquoted(b"9007199254740992"),
            AutoCast::Int(9007199254740992)
        );
        assert_eq!(
            autocast_unquoted(b"99999999999999999999"),
            AutoCast::BigInt(b"99999999999999999999")
        );
        assert_eq!(
            autocast_unquoted(b"-9223372036854775808"),
            AutoCast::Int(i64::MIN)
        );
        assert_eq!(
            autocast_unquoted(b"+9223372036854775807"),
            AutoCast::Int(i64::MAX)
        );
        assert_eq!(
            autocast_unquoted(b"00000000000000000000007"),
            AutoCast::Int(7)
        );
        for text in [
            "999999999999999.",
            "-.000000000000001",
            "1234567890.12345",
            "0.",
            "00.00000",
        ] {
            assert_eq!(
                autocast_unquoted(text.as_bytes()),
                AutoCast::Float(text.parse::<f64>().unwrap())
            );
        }
        for text in [
            "+",
            ".",
            "-.",
            "2026-01-31",
            "1.0.3",
            "1e+",
            "+inf",
            "0x1p2",
        ] {
            assert_eq!(
                autocast_unquoted(text.as_bytes()),
                AutoCast::Str(text.as_bytes())
            );
        }
        assert_eq!(autocast_unquoted(b"3.14"), AutoCast::Float(3.14));
        assert_eq!(autocast_unquoted(b".25"), AutoCast::Float(0.25));
        assert_eq!(autocast_unquoted(b"-.5"), AutoCast::Float(-0.5));
        assert_eq!(autocast_unquoted(b"1.5e2"), AutoCast::Float(150.0));
        assert_eq!(autocast_unquoted(b"-1e-500"), AutoCast::Float(0.0));
        assert_eq!(autocast_unquoted(b"1e309"), AutoCast::Str(b"1e309"));
        assert_eq!(autocast_unquoted(b"Infinity"), AutoCast::Str(b"Infinity"));
        assert_eq!(autocast_unquoted(b"NaN"), AutoCast::Str(b"NaN"));
        assert_eq!(autocast_unquoted(b" 42"), AutoCast::Str(b" 42"));
        assert_eq!(autocast_unquoted(b"1e"), AutoCast::Str(b"1e"));
        assert_eq!(autocast_unquoted(b"1.e2.2"), AutoCast::Str(b"1.e2.2"));
        assert_eq!(autocast_unquoted(b"true"), AutoCast::Bool(true));
        assert_eq!(autocast_unquoted(b"false"), AutoCast::Bool(false));
        assert_eq!(autocast_unquoted(b"True"), AutoCast::Str(b"True"));
    }
}
