/**
 * Portable W3C WebGPU WGSL compute shaders for RFC 4180 CSV scanning and
 * numeric columnar parsing (`f32` native and bit-exact IEEE-754 `f64` via
 * pure 32-bit integer Eisel-Lemire).
 *
 * Uses only core WebGPU WGSL features (no `f64`, no `u64`, no subgroups
 * extension required) so it runs identically across Chrome, Edge, Firefox,
 * Safari, Dawn (Node/Bun), and Vulkan/Metal/D3D12.
 */

export const SCAN_WGSL = /* wgsl */ `
struct ScanParams {
  byte_len: u32,
  num_blocks: u32,
  nl_splat: u32, // 0x0A0A0A0A for LF/CRLF, 0x0D0D0D0D for standalone CR
  wg_stride: u32,
};

@group(0) @binding(0) var<uniform> params: ScanParams;
@group(0) @binding(1) var<storage, read> csv_words: array<u32>;
@group(0) @binding(2) var<storage, read_write> block_info: array<vec4<u32>>;     // (parity, nl_if_0, nl_if_1, 0)
@group(0) @binding(3) var<storage, read_write> block_resolved: array<vec2<u32>>; // (entry_parity, row_base)
@group(0) @binding(4) var<storage, read_write> row_offsets: array<u32>;

var<workgroup> wg_parity: array<u32, 256>;
var<workgroup> wg_c0: array<u32, 256>;
var<workgroup> wg_c1: array<u32, 256>;

fn swar_eq_mask4(w: u32, target_splat: u32) -> u32 {
  let x = w ^ target_splat;
  let z = (x - 0x01010101u) & (~x) & 0x80808080u;
  return ((z >> 7u) & 1u) | ((z >> 14u) & 2u) | ((z >> 21u) & 4u) | ((z >> 28u) & 8u);
}

fn load_16_masks(thread_byte_base: u32) -> vec2<u32> {
  let word_base = thread_byte_base >> 2u;
  var q_mask = 0u;
  var nl_mask = 0u;
  let max_words = arrayLength(&csv_words);
  let nl_splat = params.nl_splat;
  for (var i = 0u; i < 4u; i++) {
    let widx = word_base + i;
    if (widx < max_words) {
      let w = csv_words[widx];
      q_mask |= swar_eq_mask4(w, 0x22222222u) << (i * 4u);
      nl_mask |= swar_eq_mask4(w, nl_splat) << (i * 4u);
    }
  }
  if (thread_byte_base + 16u > params.byte_len) {
    let valid = select(0u, params.byte_len - thread_byte_base, params.byte_len > thread_byte_base);
    let keep = select((1u << valid) - 1u, 0xFFFFu, valid >= 16u);
    q_mask &= keep;
    nl_mask &= keep;
  }
  return vec2<u32>(q_mask, nl_mask);
}

fn prefix_xor16_exclusive(q_mask: u32) -> u32 {
  var p = q_mask;
  p ^= p << 1u;
  p ^= p << 2u;
  p ^= p << 4u;
  p ^= p << 8u;
  return (p << 1u) & 0xFFFFu;
}

@compute @workgroup_size(256)
fn scan_blocks(
  @builtin(local_invocation_id) lid_v: vec3<u32>,
  @builtin(workgroup_id) wgid_v: vec3<u32>,
) {
  let lid = lid_v.x;
  let wgid = wgid_v.y * params.wg_stride + wgid_v.x;
  if (wgid >= params.num_blocks) { return; }

  let byte_base = (wgid * 256u + lid) * 16u;
  let masks = load_16_masks(byte_base);
  let q_mask = masks.x;
  let nl_mask = masks.y;

  let local_parity = countOneBits(q_mask) & 1u;
  wg_parity[lid] = local_parity;
  workgroupBarrier();

  for (var offset = 1u; offset < 256u; offset <<= 1u) {
    let prev = select(0u, wg_parity[lid - offset], lid >= offset);
    workgroupBarrier();
    wg_parity[lid] ^= prev;
    workgroupBarrier();
  }
  let entry_p = wg_parity[lid] ^ local_parity;

  var in_q_before = prefix_xor16_exclusive(q_mask);
  if (entry_p == 1u) {
    in_q_before = (~in_q_before) & 0xFFFFu;
  }

  let c0 = countOneBits(nl_mask & (~in_q_before & 0xFFFFu));
  let c1 = countOneBits(nl_mask & in_q_before);
  wg_c0[lid] = c0;
  wg_c1[lid] = c1;
  workgroupBarrier();

  for (var s = 128u; s > 0u; s >>= 1u) {
    if (lid < s) {
      wg_c0[lid] += wg_c0[lid + s];
      wg_c1[lid] += wg_c1[lid + s];
    }
    workgroupBarrier();
  }

  if (lid == 0u) {
    block_info[wgid] = vec4<u32>(wg_parity[255], wg_c0[0], wg_c1[0], 0u);
  }
}

var<workgroup> slice_p: array<u32, 256>;
var<workgroup> slice_r0: array<u32, 256>;
var<workgroup> slice_r1: array<u32, 256>;
var<workgroup> slice_entry_p: array<u32, 256>;
var<workgroup> slice_row_base: array<u32, 256>;

@compute @workgroup_size(256)
fn resolve_blocks(@builtin(local_invocation_id) lid_v: vec3<u32>) {
  let lid = lid_v.x;
  let nb = params.num_blocks;
  let per = (nb + 255u) / 256u;
  let start = lid * per;
  let end = min(start + per, nb);

  var p = 0u;
  var r0 = 0u;
  var r1 = 0u;
  for (var b = start; b < end; b++) {
    let info = block_info[b];
    r0 += select(info.y, info.z, p == 1u);
    r1 += select(info.z, info.y, p == 1u);
    p ^= info.x;
  }
  slice_p[lid] = p;
  slice_r0[lid] = r0;
  slice_r1[lid] = r1;
  workgroupBarrier();

  if (lid == 0u) {
    var gp = 0u;
    var grow = 0u;
    for (var i = 0u; i < 256u; i++) {
      slice_entry_p[i] = gp;
      slice_row_base[i] = grow;
      grow += select(slice_r0[i], slice_r1[i], gp == 1u);
      gp ^= slice_p[i];
    }
    block_resolved[nb] = vec2<u32>(gp, grow);
  }
  workgroupBarrier();

  var cur_p = slice_entry_p[lid];
  var cur_row = slice_row_base[lid];
  for (var b = start; b < end; b++) {
    let info = block_info[b];
    block_resolved[b] = vec2<u32>(cur_p, cur_row);
    cur_row += select(info.y, info.z, cur_p == 1u);
    cur_p ^= info.x;
  }
}

@compute @workgroup_size(256)
fn scatter_offsets(
  @builtin(local_invocation_id) lid_v: vec3<u32>,
  @builtin(workgroup_id) wgid_v: vec3<u32>,
) {
  let lid = lid_v.x;
  let wgid = wgid_v.y * params.wg_stride + wgid_v.x;
  if (wgid >= params.num_blocks) { return; }

  let byte_base = (wgid * 256u + lid) * 16u;
  let masks = load_16_masks(byte_base);
  let q_mask = masks.x;
  let nl_mask = masks.y;

  let local_parity = countOneBits(q_mask) & 1u;
  wg_parity[lid] = local_parity;
  workgroupBarrier();

  for (var offset = 1u; offset < 256u; offset <<= 1u) {
    let prev = select(0u, wg_parity[lid - offset], lid >= offset);
    workgroupBarrier();
    wg_parity[lid] ^= prev;
    workgroupBarrier();
  }

  let res = block_resolved[wgid];
  let entry_p = (wg_parity[lid] ^ local_parity) ^ res.x;
  var in_q_before = prefix_xor16_exclusive(q_mask);
  if (entry_p == 1u) {
    in_q_before = (~in_q_before) & 0xFFFFu;
  }
  var valid_nl = nl_mask & (~in_q_before & 0xFFFFu);
  let my_cnt = countOneBits(valid_nl);

  wg_c0[lid] = my_cnt;
  workgroupBarrier();
  for (var offset = 1u; offset < 256u; offset <<= 1u) {
    let prev = select(0u, wg_c0[lid - offset], lid >= offset);
    workgroupBarrier();
    wg_c0[lid] += prev;
    workgroupBarrier();
  }
  let local_base = wg_c0[lid] - my_cnt;
  var out_idx = res.y + local_base;

  if (wgid == 0u && lid == 0u) {
    row_offsets[0] = 0u;
  }

  while (valid_nl != 0u) {
    let bit = countTrailingZeros(valid_nl);
    row_offsets[out_idx + 1u] = byte_base + bit + 1u;
    out_idx += 1u;
    valid_nl &= valid_nl - 1u;
  }
}
`;

export const PARSE_WGSL = /* wgsl */ `
struct ParseParams {
  num_rows: u32,
  first_row_idx: u32,
  num_src_cols: u32,
  num_out_cols: u32,
  delim_byte: u32,
  nl_byte: u32,
  wg_stride: u32,
  _pad: u32,
};

@group(0) @binding(0) var<uniform> p_params: ParseParams;
@group(0) @binding(1) var<storage, read> p_csv: array<u32>;
@group(0) @binding(2) var<storage, read> p_row_offsets: array<u32>;
// Maps source column index -> output column index, or 0xFFFFFFFFu if skipped
@group(0) @binding(3) var<storage, read> p_col_map: array<u32>;
@group(0) @binding(4) var<storage, read> p_pow5: array<vec4<u32>>;
// Per-output-column validation flags (bit 0 = non-numeric/unsupported cell; last slot = structural row anomaly)
@group(0) @binding(5) var<storage, read_write> p_invalid: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> out_f64: array<vec2<u32>>;

fn get_byte_p(pos: u32) -> u32 {
  return (p_csv[pos >> 2u] >> ((pos & 3u) * 8u)) & 0xFFu;
}

// Exact 32x32 -> 64-bit unsigned multiply returning (hi, lo)
fn mul32x32(a: u32, b: u32) -> vec2<u32> {
  let a0 = a & 0xFFFFu;
  let a1 = a >> 16u;
  let b0 = b & 0xFFFFu;
  let b1 = b >> 16u;
  let p00 = a0 * b0;
  let p01 = a0 * b1;
  let p10 = a1 * b0;
  let p11 = a1 * b1;

  let mid1 = (p00 >> 16u) + (p01 & 0xFFFFu) + (p10 & 0xFFFFu);
  let lo = (p00 & 0xFFFFu) | ((mid1 & 0xFFFFu) << 16u);
  let hi = p11 + (p01 >> 16u) + (p10 >> 16u) + (mid1 >> 16u);
  return vec2<u32>(hi, lo);
}

fn mul64x64_hi(a_hi: u32, a_lo: u32, b_hi: u32, b_lo: u32) -> vec4<u32> {
  let ll = mul32x32(a_lo, b_lo);
  let lh = mul32x32(a_lo, b_hi);
  let hl = mul32x32(a_hi, b_lo);
  let hh = mul32x32(a_hi, b_hi);

  var c1 = ll.x;
  var carry1 = 0u;
  var t = c1 + lh.y; if (t < c1) { carry1 += 1u; } c1 = t;
  t = c1 + hl.y; if (t < c1) { carry1 += 1u; } c1 = t;

  var c2 = hh.y;
  var carry2 = 0u;
  t = c2 + lh.x; if (t < c2) { carry2 += 1u; } c2 = t;
  t = c2 + hl.x; if (t < c2) { carry2 += 1u; } c2 = t;
  t = c2 + carry1; if (t < c2) { carry2 += 1u; } c2 = t;

  let c3 = hh.x + carry2;
  return vec4<u32>(c3, c2, c1, ll.y);
}

struct F64Result {
  bits: vec2<u32>,
  ok: u32,
};

fn eisel_lemire_u32(sign: u32, m_hi_in: u32, m_lo_in: u32, q: i32) -> F64Result {
  // Match supacsv parseNumberFromString: -0 normalizes to +0
  if (m_hi_in == 0u && m_lo_in == 0u) {
    return F64Result(vec2<u32>(0u, 0u), 1u);
  }
  if (q < -342 || q > 308) {
    return F64Result(vec2<u32>(0u, 0u), 0u);
  }

  var lz: u32;
  var w_hi: u32;
  var w_lo: u32;
  if (m_hi_in != 0u) {
    lz = countLeadingZeros(m_hi_in);
    if (lz == 0u) {
      w_hi = m_hi_in;
      w_lo = m_lo_in;
    } else {
      w_hi = (m_hi_in << lz) | (m_lo_in >> (32u - lz));
      w_lo = m_lo_in << lz;
    }
  } else {
    let lz_lo = countLeadingZeros(m_lo_in);
    lz = 32u + lz_lo;
    w_hi = m_lo_in << lz_lo;
    w_lo = 0u;
  }

  let entry = p_pow5[u32(q + 342)];
  let prod = mul64x64_hi(w_hi, w_lo, entry.x, entry.y);
  var hi_hi = prod.x;
  var hi_lo = prod.y;

  if ((hi_lo & 0x1FFu) == 0x1FFu) {
    let prod2 = mul64x64_hi(w_hi, w_lo, entry.z, entry.w);
    let lo_hi_sum = prod.z + prod2.x;
    let c_lo = select(0u, 1u, lo_hi_sum < prod.z);
    let mid_sum = hi_lo + c_lo;
    let c_hi = select(0u, 1u, mid_sum < hi_lo);
    hi_lo = mid_sum;
    hi_hi += c_hi;
    // If exact midpoint ambiguity still cannot be resolved by 128-bit product, let CPU resolve it
    if ((hi_lo & 0x1FFu) == 0x1FFu && (lo_hi_sum + 1u == 0u)) {
      return F64Result(vec2<u32>(0u, 0u), 0u);
    }
  }

  let upperbit = hi_hi >> 31u;
  let shift = upperbit + 9u;
  let s_hi = hi_hi >> shift;
  let s_lo = (hi_lo >> shift) | (hi_hi << (32u - shift));

  let r_lo1 = s_lo + 1u;
  let r_hi1 = s_hi + select(0u, 1u, r_lo1 < s_lo);
  var m_lo = (r_lo1 >> 1u) | ((r_hi1 & 1u) << 31u);
  var m_hi = r_hi1 >> 1u;

  var biased_exp = ((217706 * q) >> 16u) + 1086 - i32(lz) + i32(upperbit);

  if ((m_hi & (1u << 21u)) != 0u) {
    m_lo = (m_lo >> 1u) | ((m_hi & 1u) << 31u);
    m_hi >>= 1u;
    biased_exp += 1;
  }

  // Reject subnormals or infinities -> defer to CPU exact parser
  if (biased_exp <= 0 || biased_exp >= 2047) {
    return F64Result(vec2<u32>(0u, 0u), 0u);
  }

  let out_hi = (sign << 31u) | (u32(biased_exp) << 20u) | (m_hi & 0xFFFFFu);
  return F64Result(vec2<u32>(m_lo, out_hi), 1u);
}

@compute @workgroup_size(256)
fn parse_f64_cols(
  @builtin(local_invocation_id) lid_v: vec3<u32>,
  @builtin(workgroup_id) wgid_v: vec3<u32>,
) {
  let r = (wgid_v.y * p_params.wg_stride + wgid_v.x) * 256u + lid_v.x;
  let num_rows = p_params.num_rows;
  if (r >= num_rows) { return; }

  let row_slot = p_params.first_row_idx + r;
  var pos = p_row_offsets[row_slot];
  var end = p_row_offsets[row_slot + 1u];
  let delim = p_params.delim_byte;
  let nl = p_params.nl_byte;

  // Strip trailing line terminator (LF and optional preceding CR, or standalone CR)
  if (end > pos && get_byte_p(end - 1u) == nl) {
    end -= 1u;
    if (nl == 10u && end > pos && get_byte_p(end - 1u) == 13u) {
      end -= 1u;
    }
  }

  let num_src = p_params.num_src_cols;
  let num_out = p_params.num_out_cols;

  // Flag bare blank lines so host compacts/skips them cleanly (ADR-008)
  if (pos >= end) {
    atomicOr(&p_invalid[num_out], 1u);
    return;
  }

  var last_ended_with_delim = false;
  for (var src_col = 0u; src_col < num_src; src_col++) {
    let out_col = p_col_map[src_col];
    last_ended_with_delim = false;

    if (out_col == 0xFFFFFFFFu) {
      // Skip unprojected column (still detect quotes for safety)
      var in_q = false;
      while (pos < end) {
        let ch = get_byte_p(pos);
        pos += 1u;
        if (ch == 34u) { in_q = !in_q; }
        else if (ch == delim && !in_q) { last_ended_with_delim = true; break; }
      }
      continue;
    }

    if (pos >= end) {
      // Missing/ragged cell on this row -> flag column invalid
      atomicOr(&p_invalid[out_col], 1u);
      continue;
    }

    var sign = 0u;
    let c0 = get_byte_p(pos);
    if (c0 == 45u) { sign = 1u; pos += 1u; }
    else if (c0 == 43u) { pos += 1u; }

    var m_hi = 0u;
    var m_lo = 0u;
    var exp10: i32 = 0;
    var seen_dot = false;
    var has_digit = false;
    var digits = 0u;
    var valid = true;

    while (pos < end) {
      let ch = get_byte_p(pos);
      pos += 1u;
      if (ch == delim) {
        last_ended_with_delim = true;
        break;
      }
      if (ch >= 48u && ch <= 57u) {
        has_digit = true;
        let d = ch - 48u;
        if (digits < 19u) {
          let lo8 = m_lo << 3u;
          let hi8 = (m_hi << 3u) | (m_lo >> 29u);
          let lo2 = m_lo << 1u;
          let hi2 = (m_hi << 1u) | (m_lo >> 31u);
          let n_lo = lo8 + lo2;
          var c = select(0u, 1u, n_lo < lo8);
          let n_lo2 = n_lo + d;
          c += select(0u, 1u, n_lo2 < n_lo);
          m_lo = n_lo2;
          m_hi = hi8 + hi2 + c;
          if (m_hi != 0u || m_lo != 0u) { digits += 1u; }
          if (seen_dot) { exp10 -= 1; }
        } else {
          // More than 19 significant digits -> defer to CPU exact parser
          valid = false;
        }
      } else if (ch == 46u && !seen_dot) {
        seen_dot = true;
      } else if ((ch == 101u || ch == 69u) && has_digit) {
        var eneg = false;
        var has_exp_digit = false;
        if (pos < end) {
          let ec0 = get_byte_p(pos);
          if (ec0 == 45u) { eneg = true; pos += 1u; }
          else if (ec0 == 43u) { pos += 1u; }
        }
        var ev: i32 = 0;
        while (pos < end) {
          let ec = get_byte_p(pos);
          pos += 1u;
          if (ec == delim) { last_ended_with_delim = true; break; }
          if (ec >= 48u && ec <= 57u) {
            has_exp_digit = true;
            if (ev < 10000) { ev = ev * 10 + i32(ec - 48u); }
          } else {
            valid = false;
          }
        }
        if (!has_exp_digit) { valid = false; }
        exp10 += select(ev, -ev, eneg);
        break;
      } else {
        valid = false;
        // Advance to delimiter so subsequent columns stay aligned
        var in_q = (ch == 34u);
        while (pos < end) {
          let skip_ch = get_byte_p(pos);
          pos += 1u;
          if (skip_ch == 34u) { in_q = !in_q; }
          else if (skip_ch == delim && !in_q) { last_ended_with_delim = true; break; }
        }
        break;
      }
    }

    if (!valid || !has_digit) {
      atomicOr(&p_invalid[out_col], 1u);
      continue;
    }

    let res = eisel_lemire_u32(sign, m_hi, m_lo, exp10);
    if (res.ok == 0u) {
      atomicOr(&p_invalid[out_col], 1u);
      continue;
    }
    out_f64[out_col * num_rows + r] = res.bits;
  }

  // Trailing extra columns on this row -> flag structural anomaly
  if (pos < end || last_ended_with_delim) {
    atomicOr(&p_invalid[num_out], 1u);
  }
}
`;

export const PARSE_F32_WGSL = /* wgsl */ `
struct ParseParams {
  num_rows: u32,
  first_row_idx: u32,
  num_src_cols: u32,
  num_out_cols: u32,
  delim_byte: u32,
  nl_byte: u32,
  wg_stride: u32,
  _pad: u32,
};

@group(0) @binding(0) var<uniform> p_params: ParseParams;
@group(0) @binding(1) var<storage, read> p_csv: array<u32>;
@group(0) @binding(2) var<storage, read> p_row_offsets: array<u32>;
@group(0) @binding(3) var<storage, read> p_col_map: array<u32>;
@group(0) @binding(4) var<storage, read_write> p_invalid: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> out_f32: array<f32>;

fn get_byte_p(pos: u32) -> u32 {
  return (p_csv[pos >> 2u] >> ((pos & 3u) * 8u)) & 0xFFu;
}

const POW10_F32 = array<f32, 39>(
  1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10,
  1e11, 1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20,
  1e21, 1e22, 1e23, 1e24, 1e25, 1e26, 1e27, 1e28, 1e29, 1e30,
  1e31, 1e32, 1e33, 1e34, 1e35, 1e36, 1e37, 1e38
);

@compute @workgroup_size(256)
fn parse_f32_cols(
  @builtin(local_invocation_id) lid_v: vec3<u32>,
  @builtin(workgroup_id) wgid_v: vec3<u32>,
) {
  let r = (wgid_v.y * p_params.wg_stride + wgid_v.x) * 256u + lid_v.x;
  let num_rows = p_params.num_rows;
  if (r >= num_rows) { return; }

  let row_slot = p_params.first_row_idx + r;
  var pos = p_row_offsets[row_slot];
  var end = p_row_offsets[row_slot + 1u];
  let delim = p_params.delim_byte;
  let nl = p_params.nl_byte;

  if (end > pos && get_byte_p(end - 1u) == nl) {
    end -= 1u;
    if (nl == 10u && end > pos && get_byte_p(end - 1u) == 13u) {
      end -= 1u;
    }
  }

  let num_src = p_params.num_src_cols;
  let num_out = p_params.num_out_cols;

  if (pos >= end) {
    atomicOr(&p_invalid[num_out], 1u);
    return;
  }

  var last_ended_with_delim = false;
  for (var src_col = 0u; src_col < num_src; src_col++) {
    let out_col = p_col_map[src_col];
    last_ended_with_delim = false;

    if (out_col == 0xFFFFFFFFu) {
      var in_q = false;
      while (pos < end) {
        let ch = get_byte_p(pos);
        pos += 1u;
        if (ch == 34u) { in_q = !in_q; }
        else if (ch == delim && !in_q) { last_ended_with_delim = true; break; }
      }
      continue;
    }

    if (pos >= end) {
      atomicOr(&p_invalid[out_col], 1u);
      continue;
    }

    var neg = false;
    let c0 = get_byte_p(pos);
    if (c0 == 45u) { neg = true; pos += 1u; }
    else if (c0 == 43u) { pos += 1u; }

    var val: f32 = 0.0;
    var exp10: i32 = 0;
    var seen_dot = false;
    var has_digit = false;
    var valid = true;

    while (pos < end) {
      let ch = get_byte_p(pos);
      pos += 1u;
      if (ch == delim) { last_ended_with_delim = true; break; }
      if (ch >= 48u && ch <= 57u) {
        has_digit = true;
        val = val * 10.0 + f32(ch - 48u);
        if (seen_dot) { exp10 -= 1; }
      } else if (ch == 46u && !seen_dot) {
        seen_dot = true;
      } else if ((ch == 101u || ch == 69u) && has_digit) {
        var eneg = false;
        var has_exp_digit = false;
        if (pos < end) {
          let ec0 = get_byte_p(pos);
          if (ec0 == 45u) { eneg = true; pos += 1u; }
          else if (ec0 == 43u) { pos += 1u; }
        }
        var ev: i32 = 0;
        while (pos < end) {
          let ec = get_byte_p(pos);
          pos += 1u;
          if (ec == delim) { last_ended_with_delim = true; break; }
          if (ec >= 48u && ec <= 57u) {
            has_exp_digit = true;
            if (ev < 1000) { ev = ev * 10 + i32(ec - 48u); }
          } else {
            valid = false;
          }
        }
        if (!has_exp_digit) { valid = false; }
        exp10 += select(ev, -ev, eneg);
        break;
      } else {
        valid = false;
        var in_q = (ch == 34u);
        while (pos < end) {
          let skip_ch = get_byte_p(pos);
          pos += 1u;
          if (skip_ch == 34u) { in_q = !in_q; }
          else if (skip_ch == delim && !in_q) { last_ended_with_delim = true; break; }
        }
        break;
      }
    }

    if (!valid || !has_digit || exp10 < -38 || exp10 > 38) {
      atomicOr(&p_invalid[out_col], 1u);
      continue;
    }

    if (exp10 > 0) {
      val *= POW10_F32[u32(exp10)];
    } else if (exp10 < 0) {
      val /= POW10_F32[u32(-exp10)];
    }
    if (neg && val != 0.0) { val = -val; }
    out_f32[out_col * num_rows + r] = val;
  }

  if (pos < end || last_ended_with_delim) {
    atomicOr(&p_invalid[num_out], 1u);
  }
}
`;
