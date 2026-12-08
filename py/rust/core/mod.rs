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

/// Choose a worker budget up to `cpus - 1` so the main thread / OS retains headroom.
#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn worker_budget(cap: usize, max_by_work: usize) -> usize {
    static DEFAULT_WORKERS: OnceLock<usize> = OnceLock::new();
    let default = *DEFAULT_WORKERS.get_or_init(|| {
        let cpus = std::thread::available_parallelism().map_or(1, usize::from);
        cpus.saturating_sub(1).max(1)
    });
    default.min(cap).min(max_by_work).max(1)
}

/// Mix both halves of an IEEE-754 bit pattern into a power-of-two cache.
#[inline]
pub(crate) fn float_slot<const SLOTS: usize>(bits: u64) -> usize {
    const { assert!(SLOTS > 1 && SLOTS.is_power_of_two()) };
    let mixed = (bits ^ (bits >> 32)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    (mixed >> (u64::BITS - SLOTS.ilog2())) as usize
}
