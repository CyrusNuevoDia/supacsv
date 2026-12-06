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
fn decimal_fraction(mut whole: i64, fraction: &[u8]) -> Result<i64, u8> {
    match fraction {
        [a] => {
            let digit = a.wrapping_sub(b'0');
            if digit <= 9 {
                return Ok(whole * 10 + i64::from(digit));
            }
            Err(*a)
        }
        [a, b] => {
            let tens = a.wrapping_sub(b'0');
            let ones = b.wrapping_sub(b'0');
            if tens > 9 {
                return Err(*a);
            }
            if ones > 9 {
                return Err(*b);
            }
            Ok(whole * 100 + i64::from(tens) * 10 + i64::from(ones))
        }
        [a, b, c, d, e, f, g, h] => {
            let digits =
                u64::from_le_bytes([*a, *b, *c, *d, *e, *f, *g, *h]) ^ 0x3030_3030_3030_3030;
            // XOR maps ASCII '0' through '9' to 0 through 9. Any larger lane
            // either has its high bit set already or sets it when adding 118.
            let invalid =
                (digits | digits.wrapping_add(0x7676_7676_7676_7676)) & 0x8080_8080_8080_8080;
            if invalid != 0 {
                return Err(fraction[invalid.trailing_zeros() as usize / 8]);
            }
            // Collapse eight digit lanes into pairs, then quads, then one integer.
            let pairs = (digits.wrapping_mul(2_561) >> 8) & 0x00ff_00ff_00ff_00ff;
            let quads = (pairs.wrapping_mul(6_553_601) >> 16) & 0x0000_ffff_0000_ffff;
            let decimal = quads.wrapping_mul(42_949_672_960_001) >> 32;
            Ok(whole * 100_000_000 + decimal as i64)
        }
        _ => {
            for &byte in fraction {
                let digit = byte.wrapping_sub(b'0');
                if digit > 9 {
                    return Err(byte);
                }
                whole = whole * 10 + i64::from(digit);
            }
            Ok(whole)
        }
    }
}

#[cold]
fn cast_large_integer(bytes: &[u8]) -> AutoCast<'_> {
    // Only a sign and decimal digits were consumed, including leading zeros.
    let text = std::str::from_utf8(bytes).expect("validated ASCII integer");
    match text.parse::<i64>() {
        Ok(i) => AutoCast::Int(i),
        Err(_) => AutoCast::BigInt(bytes),
    }
}

#[inline(never)]
fn cast_general_float(bytes: &[u8]) -> AutoCast<'_> {
    match std::str::from_utf8(bytes)
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
    {
        Some(f) if f.is_finite() => AutoCast::Float(if f == 0.0 { 0.0 } else { f }),
        _ => AutoCast::Str(bytes),
    }
}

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
        return cast_large_integer(bytes);
    }
    match digits[n] {
        b'.' if digits.len() <= 16 => {
            if digits.len() == 1 {
                return AutoCast::Str(bytes);
            }
            let fraction = &digits[n + 1..];
            match decimal_fraction(value, fraction) {
                Ok(mantissa) => {
                    // At most 15 digits, so both operands are exactly representable.
                    // IEEE division rounds the decimal to the same f64 as the full parser.
                    let f = mantissa as f64 / POW10[fraction.len()];
                    AutoCast::Float(if negative && mantissa != 0 { -f } else { f })
                }
                Err(b'e' | b'E') => cast_general_float(bytes),
                Err(_) => AutoCast::Str(bytes),
            }
        }
        b'.' | b'e' | b'E' => cast_general_float(bytes),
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
    fn test_short_decimal_bits_and_invalid_fraction_bytes() {
        for text in [
            "-0.0",
            "-0.00",
            "-0.00000000",
            "+0.01020304",
            "0.99999999",
            "-0.97123451",
            "1234567.99999999",
            ".99999999",
            "-4.99",
            "42.5",
            "1.2345e+03",
            "1.2345E-03",
        ] {
            let expected = text.parse::<f64>().unwrap();
            let expected = if expected == 0.0 { 0.0 } else { expected };
            let AutoCast::Float(actual) = autocast_unquoted(text.as_bytes()) else {
                panic!("{text} should cast to a float");
            };
            assert_eq!(actual.to_bits(), expected.to_bits(), "{text}");
        }

        for len in [1, 2, 8] {
            let mut input = b"1.23456789".to_vec();
            input.truncate(2 + len);
            for i in 2..input.len() {
                let original = input[i];
                for byte in 0u8..=255 {
                    if byte.is_ascii_digit() || matches!(byte, b'e' | b'E') {
                        continue;
                    }
                    input[i] = byte;
                    assert_eq!(autocast_unquoted(&input), AutoCast::Str(&input));
                }
                input[i] = original;
            }
        }
    }

    #[test]
    #[allow(clippy::approx_constant)]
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
            "+.",
            "2026-01-31",
            "1.0.3",
            "1e+",
            "+inf",
            "-inf",
            "+nan",
            "-nan",
            "0x1p2",
            "1.5 ",
            " 1.5",
            "1_000.5",
            "1.5_0",
            "1e1_0",
            ".e1",
            "-.e1",
            "1e+309",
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
