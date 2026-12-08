#[cfg(not(target_arch = "wasm32"))]
use std::sync::OnceLock;

pub mod cast;
pub mod detect;
pub mod encode;
pub mod float_fmt;
pub mod pool;
pub mod scanner;
pub mod skip;

/// Choose a worker budget that leaves headroom for the OS/caller and avoids
/// efficiency-core stragglers on >=12-core hybrid CPUs (mirrors ts/ parallel).
#[cfg(target_arch = "wasm32")]
#[inline]
pub(crate) fn worker_budget(_cap: usize, _max_by_work: usize) -> usize {
    1
}

/// Choose a worker budget up to `cpus - 1` (and capped at P-core count on hybrid
/// Apple Silicon CPUs so static partitions never stall on slow E-core stragglers).
#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn worker_budget(cap: usize, max_by_work: usize) -> usize {
    static DEFAULT_WORKERS: OnceLock<usize> = OnceLock::new();
    let default = *DEFAULT_WORKERS.get_or_init(|| {
        let cpus = std::thread::available_parallelism().map_or(1, usize::from);
        let base = cpus.saturating_sub(1).max(1);
        #[cfg(target_os = "macos")]
        {
            if let Some(p_cores) = macos_perf_cores()
                && p_cores >= 2
                && p_cores < base
            {
                return p_cores;
            }
        }
        base
    });
    default.min(cap).min(max_by_work).max(1)
}

#[cfg(target_os = "macos")]
fn macos_perf_cores() -> Option<usize> {
    use std::ffi::c_void;
    unsafe extern "C" {
        fn sysctlbyname(
            name: *const std::ffi::c_char,
            oldp: *mut c_void,
            oldlenp: *mut usize,
            newp: *const c_void,
            newlen: usize,
        ) -> std::ffi::c_int;
    }
    let mut val: u32 = 0;
    let mut size = std::mem::size_of::<u32>();
    let rc = unsafe {
        sysctlbyname(
            c"hw.perflevel0.physicalcpu".as_ptr(),
            (&raw mut val).cast::<c_void>(),
            &raw mut size,
            std::ptr::null(),
            0,
        )
    };
    if rc == 0 && val > 0 {
        Some(val as usize)
    } else {
        None
    }
}

/// Single-pass RFC 3629 UTF-8 validator and decoder into `u32` code points.
/// Appends decoded code points to `out` and returns `Some((char_len, max_cp))`
/// on valid UTF-8, or truncates `out` back to its original length and returns `None`.
#[inline]
pub(crate) fn decode_utf8_to_u32(bytes: &[u8], out: &mut Vec<u32>) -> Option<(usize, u32)> {
    let start = out.len();
    let len = bytes.len();
    out.reserve(len);
    let src = bytes.as_ptr();
    let base_dst = unsafe { out.as_mut_ptr().add(start) };
    let mut dst = base_dst;
    let mut i = 0usize;
    let mut max_cp = 0u32;

    while i < len {
        let b0 = unsafe { *src.add(i) };
        if b0 < 0x80 {
            let cp = u32::from(b0);
            if cp > max_cp {
                max_cp = cp;
            }
            unsafe {
                dst.write(cp);
                dst = dst.add(1);
            }
            i += 1;
        } else if b0 < 0xC2 {
            return None;
        } else if b0 < 0xE0 {
            if i + 1 >= len {
                return None;
            }
            let b1 = unsafe { *src.add(i + 1) };
            if (b1 & 0xC0) != 0x80 {
                return None;
            }
            let cp = (u32::from(b0 & 0x1F) << 6) | u32::from(b1 & 0x3F);
            if cp > max_cp {
                max_cp = cp;
            }
            unsafe {
                dst.write(cp);
                dst = dst.add(1);
            }
            i += 2;
        } else if b0 < 0xF0 {
            if i + 2 >= len {
                return None;
            }
            let b1 = unsafe { *src.add(i + 1) };
            let b2 = unsafe { *src.add(i + 2) };
            if (b1 & 0xC0) != 0x80 || (b2 & 0xC0) != 0x80 {
                return None;
            }
            // Reject overlong 3-byte sequences (E0 80..9F) and UTF-16 surrogates (ED A0..BF).
            if (b0 == 0xE0 && b1 < 0xA0) || (b0 == 0xED && b1 >= 0xA0) {
                return None;
            }
            let cp =
                (u32::from(b0 & 0x0F) << 12) | (u32::from(b1 & 0x3F) << 6) | u32::from(b2 & 0x3F);
            if cp > max_cp {
                max_cp = cp;
            }
            unsafe {
                dst.write(cp);
                dst = dst.add(1);
            }
            i += 3;
        } else if b0 <= 0xF4 {
            if i + 3 >= len {
                return None;
            }
            let b1 = unsafe { *src.add(i + 1) };
            let b2 = unsafe { *src.add(i + 2) };
            let b3 = unsafe { *src.add(i + 3) };
            if (b1 & 0xC0) != 0x80 || (b2 & 0xC0) != 0x80 || (b3 & 0xC0) != 0x80 {
                return None;
            }
            // Reject overlong 4-byte sequences (F0 80..8F) and > U+10FFFF (F4 90..BF).
            if (b0 == 0xF0 && b1 < 0x90) || (b0 == 0xF4 && b1 >= 0x90) {
                return None;
            }
            let cp = (u32::from(b0 & 0x07) << 18)
                | (u32::from(b1 & 0x3F) << 12)
                | (u32::from(b2 & 0x3F) << 6)
                | u32::from(b3 & 0x3F);
            if cp > max_cp {
                max_cp = cp;
            }
            unsafe {
                dst.write(cp);
                dst = dst.add(1);
            }
            i += 4;
        } else {
            return None;
        }
    }

    let char_len = unsafe { dst.offset_from(base_dst) as usize };
    unsafe { out.set_len(start + char_len) };
    Some((char_len, max_cp))
}

/// Mix both halves of an IEEE-754 bit pattern into a power-of-two cache.
#[inline]
pub(crate) fn float_slot<const SLOTS: usize>(bits: u64) -> usize {
    const { assert!(SLOTS > 1 && SLOTS.is_power_of_two()) };
    let mixed = (bits ^ (bits >> 32)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    (mixed >> (u64::BITS - SLOTS.ilog2())) as usize
}
