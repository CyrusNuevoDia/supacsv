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

/// Strict finite number validator matching `^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$`.
/// Returns `Some((is_integer, neg))` when syntax is valid, or `None` for non-numeric text.
#[inline(always)]
fn classify_number(bytes: &[u8]) -> Option<(bool, bool)> {
    let len = bytes.len();
    if len == 0 {
        return None;
    }
    let mut i = 0usize;
    let mut neg = false;
    let b0 = bytes[0];
    if b0 == b'-' || b0 == b'+' {
        if len == 1 {
            return None;
        }
        neg = b0 == b'-';
        i = 1;
    }

    let mut has_digits = false;
    while i < len && bytes[i].is_ascii_digit() {
        has_digits = true;
        i += 1;
    }
    if i == len {
        return Some((true, neg));
    }

    if bytes[i] == b'.' {
        i += 1;
        while i < len && bytes[i].is_ascii_digit() {
            has_digits = true;
            i += 1;
        }
        if !has_digits {
            return None;
        }
        if i == len {
            return Some((false, neg));
        }
    } else if !has_digits {
        return None;
    }

    if bytes[i] == b'e' || bytes[i] == b'E' {
        i += 1;
        if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        if i >= len {
            return None;
        }
        while i < len {
            if !bytes[i].is_ascii_digit() {
                return None;
            }
            i += 1;
        }
        return Some((false, neg));
    }

    None
}

#[inline(always)]
fn parse_int_fast(bytes: &[u8], neg: bool) -> Option<i64> {
    let start = usize::from(bytes[0] == b'-' || bytes[0] == b'+');
    let digits = &bytes[start..];
    if digits.len() <= 18 {
        let mut acc: i64 = 0;
        for &d in digits {
            acc = acc * 10 + i64::from(d - b'0');
        }
        return Some(if neg && acc != 0 { -acc } else { acc });
    }
    // Check exact i64 fit for 19-digit numbers.
    let mut acc: i64 = 0;
    if neg {
        for &d in digits {
            acc = acc.checked_mul(10)?.checked_sub(i64::from(d - b'0'))?;
        }
    } else {
        for &d in digits {
            acc = acc.checked_mul(10)?.checked_add(i64::from(d - b'0'))?;
        }
    }
    Some(acc)
}

#[inline(always)]
pub fn autocast_unquoted(bytes: &[u8]) -> AutoCast<'_> {
    if bytes.is_empty() {
        return AutoCast::Empty;
    }
    match CAST_LEAD[bytes[0] as usize] {
        1 => {
            if let Some((is_int, neg)) = classify_number(bytes) {
                if is_int {
                    if let Some(v) = parse_int_fast(bytes, neg) {
                        return AutoCast::Int(v);
                    }
                    return AutoCast::BigInt(bytes);
                }
                if let Ok(v) = fast_float2::parse::<f64, _>(bytes)
                    && v.is_finite()
                {
                    return AutoCast::Float(if v == 0.0 { 0.0 } else { v });
                }
            }
            AutoCast::Str(bytes)
        }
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
