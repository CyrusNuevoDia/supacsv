//! Pure-Rust Ryū shortest-roundtrip `f64` formatter matching CPython's
//! `PyOS_double_to_string(v, 'r', 0, Py_DTSF_ADD_DOT_0, NULL)`.
//!
//! Zero heap allocations, zero GIL dependency, and thread-safe for parallel
//! worker encoding.

use std::sync::OnceLock;

const DOUBLE_POW5_INV_BITCOUNT: i32 = 125;
const DOUBLE_POW5_BITCOUNT: i32 = 125;
const POW5_SPLIT_LEN: usize = 326;
const POW5_INV_SPLIT_LEN: usize = 342;

const DIGIT_PAIRS: &[u8; 200] = b"00010203040506070809\
10111213141516171819\
20212223242526272829\
30313233343536373839\
40414243444546474849\
50515253545556575859\
60616263646566676869\
70717273747576777879\
80818283848586878889\
90919293949596979899";

struct Tables {
    pow5_split: [(u64, u64); POW5_SPLIT_LEN],
    pow5_inv_split: [(u64, u64); POW5_INV_SPLIT_LEN],
}

static TABLES: OnceLock<Tables> = OnceLock::new();

#[inline]
fn tables() -> &'static Tables {
    TABLES.get_or_init(build_tables)
}

// 896-bit unsigned integer (14 * 64 bits) — enough for 5^341 (792 bits).
const LIMBS: usize = 14;

fn big_mul5(a: &mut [u64; LIMBS]) {
    let mut carry = 0u128;
    for limb in a.iter_mut() {
        let prod = (*limb as u128) * 5 + carry;
        *limb = prod as u64;
        carry = prod >> 64;
    }
}

fn big_bit_len(a: &[u64; LIMBS]) -> u32 {
    for i in (0..LIMBS).rev() {
        if a[i] != 0 {
            return (i as u32) * 64 + (64 - a[i].leading_zeros());
        }
    }
    0
}

fn big_extract_u128(a: &[u64; LIMBS], shift_right: u32) -> u128 {
    let word = (shift_right / 64) as usize;
    let bit = shift_right % 64;
    let lo = if word < LIMBS { a[word] } else { 0 };
    let mid = if word + 1 < LIMBS { a[word + 1] } else { 0 };
    let hi = if word + 2 < LIMBS { a[word + 2] } else { 0 };
    let v0 = if bit == 0 {
        lo
    } else {
        (lo >> bit) | (mid << (64 - bit))
    };
    let v1 = if bit == 0 {
        mid
    } else {
        (mid >> bit) | (hi << (64 - bit))
    };
    (v0 as u128) | ((v1 as u128) << 64)
}

fn big_ge(a: &[u64; LIMBS], b: &[u64; LIMBS]) -> bool {
    for i in (0..LIMBS).rev() {
        if a[i] != b[i] {
            return a[i] > b[i];
        }
    }
    true
}

fn big_sub_assign(a: &mut [u64; LIMBS], b: &[u64; LIMBS]) {
    let mut borrow = 0u64;
    for i in 0..LIMBS {
        let (d1, b1) = a[i].overflowing_sub(b[i]);
        let (d2, b2) = d1.overflowing_sub(borrow);
        a[i] = d2;
        borrow = u64::from(b1 | b2);
    }
}

fn big_shl1(a: &mut [u64; LIMBS]) {
    let mut carry = 0u64;
    for limb in a.iter_mut() {
        let next = *limb >> 63;
        *limb = (*limb << 1) | carry;
        carry = next;
    }
}

fn build_tables() -> Tables {
    let mut pow5_split = [(0u64, 0u64); POW5_SPLIT_LEN];
    let mut pow5_inv_split = [(0u64, 0u64); POW5_INV_SPLIT_LEN];

    let mut pow5 = [0u64; LIMBS];
    pow5[0] = 1;

    let max_n = POW5_SPLIT_LEN.max(POW5_INV_SPLIT_LEN);
    for i in 0..max_n {
        let bl = big_bit_len(&pow5);
        if i < POW5_SPLIT_LEN {
            let val: u128 = if bl < DOUBLE_POW5_BITCOUNT as u32 {
                let raw = (pow5[0] as u128) | ((pow5[1] as u128) << 64);
                raw << (DOUBLE_POW5_BITCOUNT as u32 - bl)
            } else {
                big_extract_u128(&pow5, bl - DOUBLE_POW5_BITCOUNT as u32)
            };
            pow5_split[i] = (val as u64, (val >> 64) as u64);
        }

        if i < POW5_INV_SPLIT_LEN {
            if i == 0 {
                // 2^125 / 5^0 = 2^125 = (0, 1 << 61)
                pow5_inv_split[0] = (0, 1u64 << 61);
            } else {
                // Compute floor(2^k / 5^i) + 1 where k = 125 + bl - 1.
                // Start with remainder = 2^(bl - 1) and shift left 125 times.
                let mut rem = [0u64; LIMBS];
                let start_bit = bl - 1;
                rem[(start_bit / 64) as usize] = 1u64 << (start_bit % 64);
                let mut quot = 0u128;
                for _ in 0..=DOUBLE_POW5_INV_BITCOUNT {
                    quot <<= 1;
                    if big_ge(&rem, &pow5) {
                        big_sub_assign(&mut rem, &pow5);
                        quot |= 1;
                    }
                    big_shl1(&mut rem);
                }
                // 5^i does not divide 2^k for i >= 1, so ceil = floor + 1.
                let val = quot + 1;
                pow5_inv_split[i] = (val as u64, (val >> 64) as u64);
            }
        }

        big_mul5(&mut pow5);
    }

    Tables {
        pow5_split,
        pow5_inv_split,
    }
}

#[inline(always)]
fn pow5bits(e: i32) -> i32 {
    (((e as u32).wrapping_mul(1_217_359)) >> 19) as i32 + 1
}

#[inline(always)]
fn log10_pow2(e: i32) -> u32 {
    ((e as u32).wrapping_mul(78_913)) >> 18
}

#[inline(always)]
fn log10_pow5(e: i32) -> u32 {
    ((e as u32).wrapping_mul(732_923)) >> 20
}

#[inline(always)]
fn pow5_factor(mut value: u64) -> u32 {
    let mut count = 0u32;
    loop {
        let q = value / 5;
        let r = value % 5;
        if r != 0 {
            return count;
        }
        value = q;
        count += 1;
    }
}

#[inline(always)]
fn multiple_of_power_of_5(value: u64, p: u32) -> bool {
    pow5_factor(value) >= p
}

#[inline(always)]
fn multiple_of_power_of_2(value: u64, p: u32) -> bool {
    (value & ((1u64 << p) - 1)) == 0
}

#[inline(always)]
fn mul_shift_64(m: u64, mul: (u64, u64), j: u32) -> u64 {
    let b0 = (m as u128) * (mul.0 as u128);
    let b2 = (m as u128) * (mul.1 as u128);
    (((b0 >> 64) + b2) >> (j - 64)) as u64
}

#[inline(always)]
fn mul_shift_all_64(
    m: u64,
    mul: (u64, u64),
    j: u32,
    vp: &mut u64,
    vm: &mut u64,
    mm_shift: u32,
) -> u64 {
    *vp = mul_shift_64(4 * m + 2, mul, j);
    *vm = mul_shift_64(4 * m - 1 - u64::from(mm_shift), mul, j);
    mul_shift_64(4 * m, mul, j)
}

#[inline]
fn d2d(ieee_mantissa: u64, ieee_exponent: u32) -> (u64, i32) {
    let (e2, m2) = if ieee_exponent == 0 {
        (1 - 1023 - 52 - 2, ieee_mantissa)
    } else {
        (
            ieee_exponent as i32 - 1023 - 52 - 2,
            (1u64 << 52) | ieee_mantissa,
        )
    };
    let even = (m2 & 1) == 0;
    let accept_bounds = even;

    let mv = 4 * m2;
    let mm_shift = u32::from(ieee_mantissa != 0 || ieee_exponent <= 1);

    let mut vr: u64;
    let mut vp: u64 = 0;
    let mut vm: u64 = 0;
    let e10: i32;
    let mut vm_is_trailing_zeros = false;
    let mut vr_is_trailing_zeros = false;

    let tbl = tables();

    if e2 >= 0 {
        let q = log10_pow2(e2).saturating_sub(u32::from(e2 > 3));
        e10 = q as i32;
        let k = DOUBLE_POW5_INV_BITCOUNT + pow5bits(q as i32) - 1;
        let i = -e2 + q as i32 + k;
        vr = mul_shift_all_64(
            m2,
            tbl.pow5_inv_split[q as usize],
            i as u32,
            &mut vp,
            &mut vm,
            mm_shift,
        );
        if q <= 21 {
            if mv.is_multiple_of(5) {
                vr_is_trailing_zeros = multiple_of_power_of_5(mv, q);
            } else if accept_bounds {
                vm_is_trailing_zeros = multiple_of_power_of_5(mv - 1 - u64::from(mm_shift), q);
            } else {
                vp -= u64::from(multiple_of_power_of_5(mv + 2, q));
            }
        }
    } else {
        let q = log10_pow5(-e2).saturating_sub(u32::from(-e2 > 1));
        e10 = q as i32 + e2;
        let i = -e2 - q as i32;
        let k = pow5bits(i) - DOUBLE_POW5_BITCOUNT;
        let j = q as i32 - k;
        vr = mul_shift_all_64(
            m2,
            tbl.pow5_split[i as usize],
            j as u32,
            &mut vp,
            &mut vm,
            mm_shift,
        );
        if q <= 1 {
            vr_is_trailing_zeros = true;
            if accept_bounds {
                vm_is_trailing_zeros = mm_shift == 1;
            } else {
                vp -= 1;
            }
        } else if q < 63 {
            vr_is_trailing_zeros = multiple_of_power_of_2(mv, q);
        }
    }

    let mut removed = 0i32;
    let mut last_removed_digit = 0u8;

    let output: u64 = if vm_is_trailing_zeros || vr_is_trailing_zeros {
        loop {
            let vp_div10 = vp / 10;
            let vm_div10 = vm / 10;
            if vp_div10 <= vm_div10 {
                break;
            }
            let vm_mod10 = vm % 10;
            let vr_div10 = vr / 10;
            let vr_mod10 = vr % 10;
            vm_is_trailing_zeros &= vm_mod10 == 0;
            vr_is_trailing_zeros &= last_removed_digit == 0;
            last_removed_digit = vr_mod10 as u8;
            vr = vr_div10;
            vp = vp_div10;
            vm = vm_div10;
            removed += 1;
        }
        if vm_is_trailing_zeros {
            loop {
                let vm_div10 = vm / 10;
                let vm_mod10 = vm % 10;
                if vm_mod10 != 0 {
                    break;
                }
                let vp_div10 = vp / 10;
                let vr_div10 = vr / 10;
                let vr_mod10 = vr % 10;
                vr_is_trailing_zeros &= last_removed_digit == 0;
                last_removed_digit = vr_mod10 as u8;
                vr = vr_div10;
                vp = vp_div10;
                vm = vm_div10;
                removed += 1;
            }
        }
        if vr_is_trailing_zeros && last_removed_digit == 5 && vr.is_multiple_of(2) {
            last_removed_digit = 4;
        }
        vr + u64::from(
            (vr == vm && (!accept_bounds || !vm_is_trailing_zeros)) || last_removed_digit >= 5,
        )
    } else {
        let mut round_up = false;
        let vp_div100 = vp / 100;
        let vm_div100 = vm / 100;
        if vp_div100 > vm_div100 {
            let vr_div100 = vr / 100;
            let vr_mod100 = vr % 100;
            round_up = vr_mod100 >= 50;
            vr = vr_div100;
            vp = vp_div100;
            vm = vm_div100;
            removed += 2;
        }
        loop {
            let vp_div10 = vp / 10;
            let vm_div10 = vm / 10;
            if vp_div10 <= vm_div10 {
                break;
            }
            let vr_div10 = vr / 10;
            let vr_mod10 = vr % 10;
            round_up = vr_mod10 >= 5;
            vr = vr_div10;
            vp = vp_div10;
            vm = vm_div10;
            removed += 1;
        }
        vr + u64::from(vr == vm || round_up)
    };

    let exp = e10 + removed;
    (output, exp)
}

/// Write `output` (up to 17 decimal digits) into `digits` and return `(start, len)`.
#[inline(always)]
fn write_decimal_digits(mut v: u64, digits: &mut [u8; 20]) -> usize {
    let mut pos = 20usize;
    while v >= 100 {
        let idx = ((v % 100) as usize) * 2;
        v /= 100;
        pos -= 2;
        digits[pos] = DIGIT_PAIRS[idx];
        digits[pos + 1] = DIGIT_PAIRS[idx + 1];
    }
    if v >= 10 {
        let idx = (v as usize) * 2;
        pos -= 2;
        digits[pos] = DIGIT_PAIRS[idx];
        digits[pos + 1] = DIGIT_PAIRS[idx + 1];
    } else {
        pos -= 1;
        digits[pos] = b'0' + (v as u8);
    }
    pos
}

/// Format an `f64` into `buf` matching `supacsv`'s Python float representation
/// (`NaN`, `Infinity`, `-Infinity`, `0.0` for ±0.0, and CPython's
/// `PyOS_double_to_string(v, 'r', 0, Py_DTSF_ADD_DOT_0, NULL)`).
#[inline]
pub fn format_f64_py(v: f64, buf: &mut [u8; 32]) -> &[u8] {
    let bits = v.to_bits();
    let sign = (bits >> 63) != 0;
    let ieee_exponent = ((bits >> 52) & 0x7ff) as u32;
    let ieee_mantissa = bits & ((1u64 << 52) - 1);

    if ieee_exponent == 0x7ff {
        let s: &[u8] = if ieee_mantissa != 0 {
            b"NaN"
        } else if sign {
            b"-Infinity"
        } else {
            b"Infinity"
        };
        buf[..s.len()].copy_from_slice(s);
        return &buf[..s.len()];
    }
    if ieee_exponent == 0 && ieee_mantissa == 0 {
        buf[..3].copy_from_slice(b"0.0");
        return &buf[..3];
    }

    // Fast path for exact hundredths (1–2 decimal places, e.g. sensor/currency values):
    // consecutive hundredths in [0.01, 1_000_000.0] are > 1 ULP apart, so an exact
    // round-trip uniquely identifies the shortest decimal representation.
    let abs = f64::from_bits(bits & !(1u64 << 63));
    if (0.01..=1_000_000.0).contains(&abs) {
        let scaled = (abs * 100.0 + 0.5) as u32;
        if f64::from(scaled) / 100.0 == abs {
            let mut pos = 0usize;
            if sign {
                buf[pos] = b'-';
                pos += 1;
            }
            let int_part = scaled / 100;
            let frac = (scaled % 100) as usize;
            let mut ibuf = itoa::Buffer::new();
            let int_bytes = ibuf.format(int_part).as_bytes();
            buf[pos..pos + int_bytes.len()].copy_from_slice(int_bytes);
            pos += int_bytes.len();
            buf[pos] = b'.';
            let idx = frac * 2;
            buf[pos + 1] = DIGIT_PAIRS[idx];
            if !frac.is_multiple_of(10) {
                buf[pos + 2] = DIGIT_PAIRS[idx + 1];
                pos += 3;
            } else {
                pos += 2;
            }
            return &buf[..pos];
        }
    }

    let (mut mantissa, mut exp) = d2d(ieee_mantissa, ieee_exponent);
    // Strip any trailing decimal zeros (possible when d2d rounds up e.g. 99 -> 100).
    while mantissa >= 10 && mantissa.is_multiple_of(10) {
        mantissa /= 10;
        exp += 1;
    }

    let mut raw = [0u8; 20];
    let start = write_decimal_digits(mantissa, &mut raw);
    let digits = &raw[start..];
    let k = digits.len();
    let p = exp + k as i32;

    let mut pos = 0usize;
    if sign {
        buf[pos] = b'-';
        pos += 1;
    }

    if p > -4 && p <= 16 {
        if p <= 0 {
            buf[pos] = b'0';
            buf[pos + 1] = b'.';
            pos += 2;
            let zeros = (-p) as usize;
            buf[pos..pos + zeros].fill(b'0');
            pos += zeros;
            buf[pos..pos + k].copy_from_slice(digits);
            pos += k;
        } else if (p as usize) < k {
            let split = p as usize;
            buf[pos..pos + split].copy_from_slice(&digits[..split]);
            pos += split;
            buf[pos] = b'.';
            pos += 1;
            let frac = k - split;
            buf[pos..pos + frac].copy_from_slice(&digits[split..]);
            pos += frac;
        } else {
            buf[pos..pos + k].copy_from_slice(digits);
            pos += k;
            let zeros = p as usize - k;
            buf[pos..pos + zeros].fill(b'0');
            pos += zeros;
            buf[pos] = b'.';
            buf[pos + 1] = b'0';
            pos += 2;
        }
    } else {
        buf[pos] = digits[0];
        pos += 1;
        if k > 1 {
            buf[pos] = b'.';
            pos += 1;
            buf[pos..pos + k - 1].copy_from_slice(&digits[1..]);
            pos += k - 1;
        }
        buf[pos] = b'e';
        pos += 1;
        let sci_exp = p - 1;
        let abs_exp = if sci_exp < 0 {
            buf[pos] = b'-';
            pos += 1;
            (-sci_exp) as u32
        } else {
            buf[pos] = b'+';
            pos += 1;
            sci_exp as u32
        };
        if abs_exp >= 100 {
            buf[pos] = b'0' + (abs_exp / 100) as u8;
            let rem = ((abs_exp % 100) as usize) * 2;
            buf[pos + 1] = DIGIT_PAIRS[rem];
            buf[pos + 2] = DIGIT_PAIRS[rem + 1];
            pos += 3;
        } else {
            let idx = (abs_exp as usize) * 2;
            buf[pos] = DIGIT_PAIRS[idx];
            buf[pos + 1] = DIGIT_PAIRS[idx + 1];
            pos += 2;
        }
    }

    &buf[..pos]
}

#[cfg(test)]
mod tests {
    use super::format_f64_py;
    use crate::core::encode::write_f64_pyos;
    use pyo3::Python;

    #[test]
    fn ryu_matches_pyos_double_to_string_exhaustively() {
        Python::initialize();
        Python::attach(|py| {
            let mut cases = vec![
                0.0,
                -0.0,
                f64::NAN,
                f64::INFINITY,
                f64::NEG_INFINITY,
                f64::MIN_POSITIVE,
                f64::MIN_POSITIVE.next_down(),
                f64::MIN_POSITIVE.next_up(),
                f64::from_bits(1),
                f64::from_bits(2),
                f64::from_bits(0x000f_ffff_ffff_ffff),
                f64::MAX,
                f64::MIN,
                1.0,
                -1.0,
                0.1,
                0.2,
                0.3,
                0.0001,
                0.0001_f64.next_down(),
                0.0001_f64.next_up(),
                0.00009999999999999999,
                1e-4,
                1e-5,
                1e15,
                1e16,
                (1e16_f64).next_down(),
                (1e16_f64).next_up(),
                9999999999999998.0,
                2.7e-7,
                -6.6e-7,
                0.91780086,
                102.07,
                1.2345678901234567e21,
                -4.2e-12,
                1e-308,
                1e-323,
                1e308,
            ];

            // Powers of 10 and neighbors.
            for exp in -323..=308 {
                if let Ok(v) = format!("1e{exp}").parse::<f64>() {
                    cases.push(v);
                    cases.push(-v);
                    cases.push(v.next_up());
                    cases.push(v.next_down());
                }
            }

            // 100,000 pseudorandom IEEE-754 bit patterns.
            let mut rng: u64 = 0x1234_5678_9abc_def0;
            for _ in 0..100_000 {
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                cases.push(f64::from_bits(rng));
            }

            let mut buf = [0u8; 32];
            let mut expected = Vec::with_capacity(32);
            for v in cases {
                expected.clear();
                write_f64_pyos(py, &mut expected, v).unwrap();
                let actual = format_f64_py(v, &mut buf);
                assert_eq!(
                    actual,
                    expected.as_slice(),
                    "mismatch for {v:?} (bits={:#018x}): actual={:?}, expected={:?}",
                    v.to_bits(),
                    std::str::from_utf8(actual),
                    std::str::from_utf8(&expected),
                );
            }
        });
    }
}
