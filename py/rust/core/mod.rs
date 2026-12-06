pub mod cast;
pub mod detect;
pub mod encode;
pub mod scanner;
pub mod skip;

/// Mix both halves of an IEEE-754 bit pattern into a power-of-two cache.
#[inline]
pub(crate) fn float_slot<const SLOTS: usize>(bits: u64) -> usize {
    const { assert!(SLOTS > 1 && SLOTS.is_power_of_two()) };
    let mixed = (bits ^ (bits >> 32)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    (mixed >> (u64::BITS - SLOTS.ilog2())) as usize
}
