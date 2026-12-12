/**
 * Exact 128-bit normalized power-of-5 table for the Eisel-Lemire decimal-to-f64
 * algorithm over `q in [-342, 308]`.
 *
 * Generated lazily once (~0.4 ms) using native `BigInt` so the JS bundle stays tiny
 * while delivering bit-exact IEEE-754 `float64` results inside pure 32-bit WGSL.
 */
export const POW5_MIN_Q = -342;
export const POW5_MAX_Q = 308;
export const POW5_TABLE_LEN = POW5_MAX_Q - POW5_MIN_Q + 1;

let cachedTable: Uint32Array | null = null;

function bitLength(n: bigint): number {
  return n === 0n ? 0 : n.toString(2).length;
}

export function getPow5Table(): Uint32Array {
  if (cachedTable !== null) {return cachedTable;}

  const table = new Uint32Array(POW5_TABLE_LEN * 4);
  const mask32 = 0xff_ff_ff_ffn;

  for (let q = POW5_MIN_Q; q <= POW5_MAX_Q; q++) {
    let hi128: bigint;
    if (q >= 0) {
      const val = 5n ** BigInt(q);
      const bl = bitLength(val);
      hi128 = bl >= 128 ? val >> BigInt(bl - 128) : val << BigInt(128 - bl);
    } else {
      const d = 5n ** BigInt(-q);
      const s = BigInt(bitLength(d) + 127);
      hi128 = ((1n << s) / d) + 1n;
      if (bitLength(hi128) > 128) {hi128 >>= 1n;}
    }

    const idx = (q - POW5_MIN_Q) * 4;
    table[idx] = Number((hi128 >> 96n) & mask32);
    table[idx + 1] = Number((hi128 >> 64n) & mask32);
    table[idx + 2] = Number((hi128 >> 32n) & mask32);
    table[idx + 3] = Number(hi128 & mask32);
  }

  cachedTable = table;
  return table;
}
