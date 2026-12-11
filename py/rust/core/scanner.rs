use crate::core::detect::{detect_delimiter, detect_newline, is_blank_ws, strip_bom};
use crate::core::skip::{skip_rows, skip_rows_stream};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Control {
    Continue,
    Stop,
}

pub trait RowSink {
    type Error;
    fn unclosed_quote(&mut self) {}
    fn prepare_chunk(&mut self, _data: &[u8]) {}

    // A streaming sink may scan an unconfirmed buffer and return the byte
    // offset immediately after the last complete record it delivered.
    fn scan_prefix(&mut self, _data: &[u8], _cfg: ScanConfig<'_>) -> Result<usize, Self::Error> {
        Ok(0)
    }

    fn scan_complete(&mut self, data: &[u8], cfg: ScanConfig<'_>) -> Result<(), Self::Error>
    where
        Self: Sized,
    {
        scan_csv(data, cfg, self)
    }

    fn scan_complete_keep_empty(
        &mut self,
        data: &[u8],
        cfg: ScanConfig<'_>,
    ) -> Result<(), Self::Error>
    where
        Self: Sized,
    {
        scan_csv_keep_empty(data, cfg, self)
    }

    fn need_header(&self) -> bool;
    fn keep_col(&self, col: usize) -> bool;
    fn max_keep_col(&self) -> Option<usize>;
    fn begin_row(&mut self) -> Result<(), Self::Error>;
    fn cell(&mut self, col: usize, bytes: &[u8], quoted: bool) -> Result<(), Self::Error>;
    // Only the stdlib reader needs physical lines inside a logical record.
    fn count_embedded_lines(&mut self, _record: &[u8]) {}
    fn end_row(&mut self, cols_seen: usize) -> Result<Control, Self::Error>;
}

#[derive(Debug, Clone, Copy)]
pub struct ScanConfig<'a> {
    pub delim: &'a [u8],
    pub newline: &'a [u8],
    pub standard_newline: bool,
}

impl<'a> ScanConfig<'a> {
    pub fn new(delim: &'a [u8], newline: &'a [u8]) -> Self {
        let standard_newline = newline == b"\r\n" || newline == b"\n" || newline == b"\r";
        Self {
            delim,
            newline,
            standard_newline,
        }
    }
}

/// Returns `true` iff `data` contains an odd number of `b'"'` bytes.
/// Uses SIMD XOR reduction so dense-quote inputs run at memory bandwidth
/// instead of calling `memchr` per quote.
#[inline]
pub(crate) fn quote_parity_odd(data: &[u8]) -> bool {
    let len = data.len();
    let ptr = data.as_ptr();
    let full = len / 64;
    let mut parity: u8 = 0;

    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    unsafe {
        use std::arch::aarch64::*;
        let v_q = vdupq_n_u8(b'"');
        let mut acc0 = vdupq_n_u8(0);
        let mut acc1 = vdupq_n_u8(0);
        let mut acc2 = vdupq_n_u8(0);
        let mut acc3 = vdupq_n_u8(0);
        for blk in 0..full {
            let p = ptr.add(blk * 64);
            acc0 = veorq_u8(acc0, vceqq_u8(vld1q_u8(p), v_q));
            acc1 = veorq_u8(acc1, vceqq_u8(vld1q_u8(p.add(16)), v_q));
            acc2 = veorq_u8(acc2, vceqq_u8(vld1q_u8(p.add(32)), v_q));
            acc3 = veorq_u8(acc3, vceqq_u8(vld1q_u8(p.add(48)), v_q));
        }
        let combined = veorq_u8(veorq_u8(acc0, acc1), veorq_u8(acc2, acc3));
        let lanes: [u8; 16] = std::mem::transmute(combined);
        for b in lanes {
            parity ^= b & 1;
        }
    }
    #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
    unsafe {
        use std::arch::x86_64::*;
        let v_q = _mm256_set1_epi8(b'"' as i8);
        let mut acc0 = _mm256_setzero_si256();
        let mut acc1 = _mm256_setzero_si256();
        for blk in 0..full {
            let p = ptr.add(blk * 64);
            acc0 = _mm256_xor_si256(acc0, _mm256_cmpeq_epi8(_mm256_loadu_si256(p.cast()), v_q));
            acc1 = _mm256_xor_si256(
                acc1,
                _mm256_cmpeq_epi8(_mm256_loadu_si256(p.add(32).cast()), v_q),
            );
        }
        let combined = _mm256_xor_si256(acc0, acc1);
        let mask = _mm256_movemask_epi8(combined) as u32;
        parity ^= (mask.count_ones() & 1) as u8;
    }
    #[cfg(all(target_arch = "x86_64", not(target_feature = "avx2")))]
    unsafe {
        use std::arch::x86_64::*;
        let v_q = _mm_set1_epi8(b'"' as i8);
        let mut acc0 = _mm_setzero_si128();
        let mut acc1 = _mm_setzero_si128();
        for blk in 0..full {
            let p = ptr.add(blk * 64);
            acc0 = _mm_xor_si128(acc0, _mm_cmpeq_epi8(_mm_loadu_si128(p.cast()), v_q));
            acc1 = _mm_xor_si128(acc1, _mm_cmpeq_epi8(_mm_loadu_si128(p.add(16).cast()), v_q));
            acc0 = _mm_xor_si128(acc0, _mm_cmpeq_epi8(_mm_loadu_si128(p.add(32).cast()), v_q));
            acc1 = _mm_xor_si128(acc1, _mm_cmpeq_epi8(_mm_loadu_si128(p.add(48).cast()), v_q));
        }
        let combined = _mm_xor_si128(acc0, acc1);
        let mask = _mm_movemask_epi8(combined) as u32;
        parity ^= (mask.count_ones() & 1) as u8;
    }
    #[cfg(not(any(
        all(target_arch = "aarch64", target_feature = "neon"),
        target_arch = "x86_64"
    )))]
    {
        let _ = (ptr, full);
        return (memchr::memchr_iter(b'"', data).count() & 1) != 0;
    }

    for &b in &data[full * 64..] {
        parity ^= u8::from(b == b'"');
    }
    parity != 0
}

/// Returns `Some(in_quote_at_end)` if every `"` in `data` obeys strict RFC 4180
/// adjacency (opening quotes follow start/delim/newline/quote; closing quotes precede
/// end/delim/newline/quote), using 64-byte SIMD `classify_window` + `prefix_xor`.
/// Returns `None` if a permissive mid-field unquoted quote is detected so the caller
/// can fall back to the exact byte-level scanner.
#[inline]
pub(crate) fn strict_quote_state_simd(data: &[u8], delim: u8) -> Option<bool> {
    #[cfg(any(
        all(
            target_arch = "aarch64",
            target_feature = "neon",
            target_endian = "little"
        ),
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    ))]
    {
        let len = data.len();
        let mut pos = 0usize;
        let mut in_quote = false;
        let mut prev_special = true; // start of slice is a valid field boundary

        while pos + 64 <= len {
            let block = unsafe { &*(data.as_ptr().add(pos) as *const [u8; 64]) };
            let (quotes, seps) = classify_window(block, delim);
            let special = quotes | seps;
            if quotes != 0 {
                let inside = prefix_xor(quotes) ^ if in_quote { !0u64 } else { 0 };
                let open = quotes & inside;
                let close = quotes & !inside;
                let prev_ok = (special << 1) | u64::from(prev_special);
                let next_byte_special = if pos + 64 < len {
                    let b = data[pos + 64];
                    b == delim || b == b'\n' || b == b'\r' || b == b'"'
                } else {
                    true
                };
                let next_ok = (special >> 1) | (u64::from(next_byte_special) << 63);
                if ((open & !prev_ok) | (close & !next_ok)) != 0 {
                    return None;
                }
                in_quote = (inside >> 63) != 0;
            }
            prev_special = (special >> 63) != 0;
            pos += 64;
        }

        // Scalar tail (< 64 bytes)
        while pos < len {
            let b = data[pos];
            if b == b'"' {
                if in_quote {
                    let next_ok = if pos + 1 < len {
                        let nb = data[pos + 1];
                        nb == delim || nb == b'\n' || nb == b'\r' || nb == b'"'
                    } else {
                        true
                    };
                    if !next_ok {
                        return None;
                    }
                    in_quote = false;
                } else {
                    if !prev_special {
                        return None;
                    }
                    in_quote = true;
                }
                prev_special = true;
            } else {
                prev_special = b == delim || b == b'\n' || b == b'\r';
            }
            pos += 1;
        }
        Some(in_quote)
    }
    #[cfg(not(any(
        all(
            target_arch = "aarch64",
            target_feature = "neon",
            target_endian = "little"
        ),
        target_arch = "x86_64",
        all(target_arch = "wasm32", target_feature = "simd128")
    )))]
    {
        let _ = (data, delim);
        None
    }
}

pub fn embedded_lines(record: &[u8]) -> usize {
    // CRLF is one physical break. A final terminator already counts in end_row,
    // including the last newline of an unterminated quote accepted by csv.reader.
    let record = record.strip_suffix(b"\n").unwrap_or(record);
    let record = record.strip_suffix(b"\r").unwrap_or(record);
    memchr::memchr2_iter(b'\r', b'\n', record)
        .filter(|&i| record[i] == b'\r' || i == 0 || record[i - 1] != b'\r')
        .count()
}

/// Scans complete CSV bytes into `sink`.
/// Assumes any leading BOM and `skip` rows have already been stripped when whole-buffer,
/// or processes a complete-record slice produced by `StreamChunkSplitter`.
pub fn scan_csv<S: RowSink>(
    data: &[u8],
    cfg: ScanConfig<'_>,
    sink: &mut S,
) -> Result<(), S::Error> {
    scan_csv_opts::<S, false>(data, cfg, sink)
}

pub fn scan_csv_keep_empty<S: RowSink>(
    data: &[u8],
    cfg: ScanConfig<'_>,
    sink: &mut S,
) -> Result<(), S::Error> {
    scan_csv_opts::<S, true>(data, cfg, sink)
}

pub fn scan_csv_with_flags<S: RowSink>(
    data: &[u8],
    cfg: ScanConfig<'_>,
    has_quote: bool,
    has_cr: bool,
    sink: &mut S,
) -> Result<(), S::Error> {
    scan_csv_opts_with_flags::<S, false>(data, cfg, has_quote, has_cr, sink)
}

pub fn scan_csv_keep_empty_with_flags<S: RowSink>(
    data: &[u8],
    cfg: ScanConfig<'_>,
    has_quote: bool,
    has_cr: bool,
    sink: &mut S,
) -> Result<(), S::Error> {
    scan_csv_opts_with_flags::<S, true>(data, cfg, has_quote, has_cr, sink)
}

fn scan_csv_opts<S: RowSink, const KEEP_EMPTY: bool>(
    data: &[u8],
    cfg: ScanConfig<'_>,
    sink: &mut S,
) -> Result<(), S::Error> {
    if data.is_empty() {
        return Ok(());
    }

    let delim = cfg.delim;
    let can_fast_unquoted = delim.len() == 1
        && cfg.standard_newline
        && delim[0] != b'"'
        && delim[0] != b'\n'
        && delim[0] != b'\r';
    if can_fast_unquoted && memchr::memchr(b'"', data).is_none() {
        let has_cr = memchr::memchr(b'\r', data).is_some();
        return scan_csv_opts_with_flags::<S, KEEP_EMPTY>(data, cfg, false, has_cr, sink);
    }

    scan_csv_opts_with_flags::<S, KEEP_EMPTY>(data, cfg, true, true, sink)
}

fn scan_csv_opts_with_flags<S: RowSink, const KEEP_EMPTY: bool>(
    data: &[u8],
    cfg: ScanConfig<'_>,
    has_quote: bool,
    has_cr: bool,
    sink: &mut S,
) -> Result<(), S::Error> {
    if data.is_empty() {
        return Ok(());
    }

    sink.prepare_chunk(data);
    let delim = cfg.delim;
    let nl = cfg.newline;
    let delim_len = delim.len();
    let nl_len = nl.len();

    if delim_len == 1
        && cfg.standard_newline
        && delim[0] != b'"'
        && delim[0] != b'\n'
        && delim[0] != b'\r'
        && !has_quote
    {
        if !has_cr {
            return scan_unquoted_lf::<S, KEEP_EMPTY>(data, delim[0], sink);
        }
        return scan_unquoted_std::<S, KEEP_EMPTY>(data, delim[0], sink);
    }

    scan_general::<S, KEEP_EMPTY>(
        data,
        delim,
        nl,
        delim_len,
        nl_len,
        cfg.standard_newline,
        sink,
    )
}

#[inline(never)]
fn scan_unquoted_lf<S: RowSink, const KEEP_EMPTY: bool>(
    data: &[u8],
    delim: u8,
    sink: &mut S,
) -> Result<(), S::Error> {
    let len = data.len();
    let mut pos = 0usize;
    let mut scanner = UnquotedMask::default();

    while pos < len {
        if data[pos] == b'\n' {
            pos += 1;
            if KEEP_EMPTY {
                sink.begin_row()?;
                if sink.end_row(0)? == Control::Stop {
                    break;
                }
            }
            continue;
        }

        sink.begin_row()?;
        let need_hdr = sink.need_header();
        let max_keep = if need_hdr { None } else { sink.max_keep_col() };
        let mut col = 0usize;

        loop {
            match scanner.next_lf(data, pos, delim) {
                Some(hit) => {
                    if need_hdr || sink.keep_col(col) {
                        sink.cell(col, &data[pos..hit], false)?;
                    }
                    col += 1;
                    let ch = data[hit];
                    pos = hit + 1;
                    if ch == b'\n' {
                        break;
                    }
                    if let Some(max_c) = max_keep
                        && col > max_c
                    {
                        if let Some(eol_rel) = memchr::memchr(b'\n', &data[pos..]) {
                            pos += eol_rel + 1;
                        } else {
                            pos = len;
                        }
                        if pos >= scanner.base + 64 {
                            scanner.mask = 0;
                        }
                        break;
                    }
                    if pos == len {
                        if need_hdr || sink.keep_col(col) {
                            sink.cell(col, b"", false)?;
                        }
                        col += 1;
                        break;
                    }
                }
                None => {
                    if need_hdr || sink.keep_col(col) {
                        sink.cell(col, &data[pos..len], false)?;
                    }
                    col += 1;
                    pos = len;
                    break;
                }
            }
        }

        if sink.end_row(col)? == Control::Stop {
            break;
        }
    }

    Ok(())
}

#[inline(never)]
fn scan_unquoted_std<S: RowSink, const KEEP_EMPTY: bool>(
    data: &[u8],
    delim: u8,
    sink: &mut S,
) -> Result<(), S::Error> {
    let len = data.len();
    let mut pos = 0usize;
    let mut scanner = UnquotedMask::default();

    while pos < len {
        let ch = data[pos];
        if ch == b'\n' {
            pos += 1;
            if KEEP_EMPTY {
                sink.begin_row()?;
                if sink.end_row(0)? == Control::Stop {
                    break;
                }
            }
            continue;
        }
        if ch == b'\r' {
            pos += if pos + 1 < len && data[pos + 1] == b'\n' {
                2
            } else {
                1
            };
            if KEEP_EMPTY {
                sink.begin_row()?;
                if sink.end_row(0)? == Control::Stop {
                    break;
                }
            }
            continue;
        }

        sink.begin_row()?;
        let need_hdr = sink.need_header();
        let max_keep = if need_hdr { None } else { sink.max_keep_col() };
        let mut col = 0usize;

        loop {
            match scanner.next_std(data, pos, delim) {
                Some(hit) => {
                    if need_hdr || sink.keep_col(col) {
                        sink.cell(col, &data[pos..hit], false)?;
                    }
                    col += 1;
                    let b = data[hit];
                    if b == delim {
                        pos = hit + 1;
                        if let Some(max_c) = max_keep
                            && col > max_c
                        {
                            if let Some(eol_rel) = memchr::memchr2(b'\n', b'\r', &data[pos..]) {
                                let eol = pos + eol_rel;
                                pos = eol
                                    + if data[eol] == b'\r'
                                        && eol + 1 < len
                                        && data[eol + 1] == b'\n'
                                    {
                                        2
                                    } else {
                                        1
                                    };
                            } else {
                                pos = len;
                            }
                            if pos >= scanner.base + 64 {
                                scanner.mask = 0;
                            }
                            break;
                        }
                        if pos == len {
                            if need_hdr || sink.keep_col(col) {
                                sink.cell(col, b"", false)?;
                            }
                            col += 1;
                            break;
                        }
                    } else {
                        pos = hit
                            + if b == b'\r' && hit + 1 < len && data[hit + 1] == b'\n' {
                                2
                            } else {
                                1
                            };
                        break;
                    }
                }
                None => {
                    if need_hdr || sink.keep_col(col) {
                        sink.cell(col, &data[pos..len], false)?;
                    }
                    col += 1;
                    pos = len;
                    break;
                }
            }
        }

        if sink.end_row(col)? == Control::Stop {
            break;
        }
    }

    Ok(())
}

#[derive(Default)]
struct UnquotedMask {
    base: usize,
    mask: u64,
}

impl UnquotedMask {
    #[inline(always)]
    fn next_lf(&mut self, data: &[u8], pos: usize, delim: u8) -> Option<usize> {
        #[cfg(any(
            all(
                target_arch = "aarch64",
                target_feature = "neon",
                target_endian = "little"
            ),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        ))]
        {
            while self.mask != 0 {
                let hit = self.base + self.mask.trailing_zeros() as usize;
                self.mask &= self.mask - 1;
                if hit >= pos {
                    return Some(hit);
                }
            }
            let mut p = pos;
            let len = data.len();
            while p + 64 <= len {
                let block = unsafe { &*(data.as_ptr().add(p) as *const [u8; 64]) };
                let m = unquoted_lf_mask(block, delim);
                if m != 0 {
                    self.base = p;
                    self.mask = m & (m - 1);
                    return Some(p + m.trailing_zeros() as usize);
                }
                p += 64;
            }
            memchr::memchr2(delim, b'\n', &data[p..]).map(|rel| p + rel)
        }
        #[cfg(not(any(
            all(
                target_arch = "aarch64",
                target_feature = "neon",
                target_endian = "little"
            ),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        )))]
        {
            let _ = (&self.base, &self.mask);
            memchr::memchr2(delim, b'\n', &data[pos..]).map(|rel| pos + rel)
        }
    }

    #[inline(always)]
    fn next_std(&mut self, data: &[u8], pos: usize, delim: u8) -> Option<usize> {
        #[cfg(any(
            all(
                target_arch = "aarch64",
                target_feature = "neon",
                target_endian = "little"
            ),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        ))]
        {
            while self.mask != 0 {
                let hit = self.base + self.mask.trailing_zeros() as usize;
                self.mask &= self.mask - 1;
                if hit >= pos {
                    return Some(hit);
                }
            }
            let mut p = pos;
            let len = data.len();
            while p + 64 <= len {
                let block = unsafe { &*(data.as_ptr().add(p) as *const [u8; 64]) };
                let m = unquoted_std_mask(block, delim);
                if m != 0 {
                    self.base = p;
                    self.mask = m & (m - 1);
                    return Some(p + m.trailing_zeros() as usize);
                }
                p += 64;
            }
            memchr::memchr3(delim, b'\n', b'\r', &data[p..]).map(|rel| p + rel)
        }
        #[cfg(not(any(
            all(
                target_arch = "aarch64",
                target_feature = "neon",
                target_endian = "little"
            ),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        )))]
        {
            let _ = (&self.base, &self.mask);
            memchr::memchr3(delim, b'\n', b'\r', &data[pos..]).map(|rel| pos + rel)
        }
    }
}

// A window starts at a known field boundary. A prefix XOR of the quote bits
// masks out separators inside quotes, including newlines. Only keep fields
// before the first ambiguous quote so escaped quotes and permissive CSV syntax
// still go through the full scanner with its scratch buffer.
#[derive(Default)]
struct CanonicalFields {
    base: usize,
    ends: u64,
    cooldown: u8,
}

impl CanonicalFields {
    #[inline]
    fn next(&mut self, data: &[u8], start: usize, delim: u8) -> Option<usize> {
        while self.ends != 0 {
            let hit = self.base + self.ends.trailing_zeros() as usize;
            self.ends &= self.ends - 1;
            // The outer row loop consumes blank rows and both bytes of CRLF.
            if hit >= start {
                return Some(hit);
            }
        }

        if self.cooldown > 0 {
            self.cooldown -= 1;
            return None;
        }

        let block = data[start..].first_chunk::<64>()?;
        let (quotes, separators) = classify_window(block, delim);
        let mut ends = separators;
        if quotes != 0 {
            let inside = prefix_xor(quotes);

            let open = quotes & inside;
            let close = quotes & !inside;
            let bad = (open & !((separators << 1) | 1)) | (close & !(separators >> 1));
            let before_bad = !bad & bad.wrapping_sub(1);
            ends &= !inside & before_bad;
        }
        if ends == 0 {
            if quotes != 0 {
                self.cooldown = 255;
            }
            return None;
        }
        self.base = start;
        self.ends = ends & (ends - 1);
        Some(start + ends.trailing_zeros() as usize)
    }
}

#[derive(Default)]
struct QuoteMask {
    base: usize,
    mask: u64,
}

impl QuoteMask {
    #[inline(always)]
    fn skip_if_at(&mut self, pos: usize) {
        let off = pos.wrapping_sub(self.base);
        if off < 64 {
            self.mask &= !(1u64 << off);
        }
    }

    #[inline(always)]
    fn next(&mut self, data: &[u8], pos: usize) -> Option<usize> {
        #[cfg(any(
            all(
                target_arch = "aarch64",
                target_feature = "neon",
                target_endian = "little"
            ),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        ))]
        {
            while self.mask != 0 {
                let hit = self.base + self.mask.trailing_zeros() as usize;
                self.mask &= self.mask - 1;
                if hit >= pos {
                    return Some(hit);
                }
            }
            let mut p = pos;
            let len = data.len();
            while p + 64 <= len {
                let block = unsafe { &*(data.as_ptr().add(p) as *const [u8; 64]) };
                let m = quote_byte_mask(block);
                if m != 0 {
                    self.base = p;
                    self.mask = m & (m - 1);
                    return Some(p + m.trailing_zeros() as usize);
                }
                p += 64;
            }
            memchr::memchr(b'"', &data[p..]).map(|rel| p + rel)
        }
        #[cfg(not(any(
            all(
                target_arch = "aarch64",
                target_feature = "neon",
                target_endian = "little"
            ),
            target_arch = "x86_64",
            all(target_arch = "wasm32", target_feature = "simd128")
        )))]
        {
            let _ = (&self.base, &self.mask);
            memchr::memchr(b'"', &data[pos..]).map(|rel| pos + rel)
        }
    }
}

#[cfg(any(
    test,
    not(any(
        all(target_arch = "aarch64", target_feature = "aes"),
        all(target_arch = "x86_64", target_feature = "pclmulqdq"),
    ))
))]
#[inline(always)]
fn prefix_xor_scalar(mut inside: u64) -> u64 {
    inside ^= inside << 1;
    inside ^= inside << 2;
    inside ^= inside << 4;
    inside ^= inside << 8;
    inside ^= inside << 16;
    inside ^= inside << 32;
    inside
}

#[cfg(all(target_arch = "aarch64", target_feature = "aes"))]
#[inline(always)]
fn prefix_xor(mask: u64) -> u64 {
    // 1-instruction carry-less multiply by all-ones computes prefix-XOR over GF(2).
    unsafe { std::arch::aarch64::vmull_p64(mask, !0u64) as u64 }
}

#[cfg(all(target_arch = "aarch64", not(target_feature = "aes")))]
#[inline(always)]
fn prefix_xor(mask: u64) -> u64 {
    #[target_feature(enable = "aes")]
    unsafe fn pmull_xor(mask: u64) -> u64 {
        std::arch::aarch64::vmull_p64(mask, !0u64) as u64
    }
    if std::arch::is_aarch64_feature_detected!("pmull") {
        unsafe { pmull_xor(mask) }
    } else {
        prefix_xor_scalar(mask)
    }
}

#[cfg(all(target_arch = "x86_64", target_feature = "pclmulqdq"))]
#[inline(always)]
fn prefix_xor(mask: u64) -> u64 {
    use std::arch::x86_64::*;
    unsafe {
        _mm_cvtsi128_si64(_mm_clmulepi64_si128(
            _mm_set_epi64x(0, mask as i64),
            _mm_set1_epi8(-1),
            0,
        )) as u64
    }
}

#[cfg(all(target_arch = "x86_64", not(target_feature = "pclmulqdq")))]
#[inline(always)]
fn prefix_xor(mask: u64) -> u64 {
    #[target_feature(enable = "pclmulqdq")]
    unsafe fn pclmul_xor(mask: u64) -> u64 {
        use std::arch::x86_64::*;
        _mm_cvtsi128_si64(_mm_clmulepi64_si128(
            _mm_set_epi64x(0, mask as i64),
            _mm_set1_epi8(-1),
            0,
        )) as u64
    }
    if std::arch::is_x86_feature_detected!("pclmulqdq") {
        unsafe { pclmul_xor(mask) }
    } else {
        prefix_xor_scalar(mask)
    }
}

#[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
#[inline(always)]
fn prefix_xor(mask: u64) -> u64 {
    prefix_xor_scalar(mask)
}

#[cfg(all(
    target_arch = "aarch64",
    target_feature = "neon",
    target_endian = "little"
))]
#[inline]
pub(crate) fn pack_byte_mask(matches: [std::arch::aarch64::uint8x16_t; 4]) -> u64 {
    use std::arch::aarch64::*;
    unsafe {
        let weights = vld1q_u8([1, 2, 4, 8, 16, 32, 64, 128, 1, 2, 4, 8, 16, 32, 64, 128].as_ptr());
        let [a, b, c, d] = matches.map(|m| vandq_u8(m, weights));
        let pairs = vpaddq_u8(vpaddq_u8(a, b), vpaddq_u8(c, d));
        vget_lane_u64::<0>(vreinterpret_u64_u8(vpadd_u8(
            vget_low_u8(pairs),
            vget_high_u8(pairs),
        )))
    }
}

#[cfg(all(
    target_arch = "aarch64",
    target_feature = "neon",
    target_endian = "little"
))]
#[inline]
fn unquoted_lf_mask(block: &[u8; 64], delim: u8) -> u64 {
    use std::arch::aarch64::*;
    unsafe {
        let v_delim = vdupq_n_u8(delim);
        let v_lf = vdupq_n_u8(b'\n');
        let bytes: [_; 4] = std::array::from_fn(|i| vld1q_u8(block.as_ptr().add(i * 16)));
        pack_byte_mask(bytes.map(|x| vorrq_u8(vceqq_u8(x, v_delim), vceqq_u8(x, v_lf))))
    }
}

#[cfg(all(
    target_arch = "aarch64",
    target_feature = "neon",
    target_endian = "little"
))]
#[inline]
fn unquoted_std_mask(block: &[u8; 64], delim: u8) -> u64 {
    use std::arch::aarch64::*;
    unsafe {
        let v_delim = vdupq_n_u8(delim);
        let v_lf = vdupq_n_u8(b'\n');
        let v_cr = vdupq_n_u8(b'\r');
        let bytes: [_; 4] = std::array::from_fn(|i| vld1q_u8(block.as_ptr().add(i * 16)));
        pack_byte_mask(bytes.map(|x| {
            vorrq_u8(
                vorrq_u8(vceqq_u8(x, v_delim), vceqq_u8(x, v_lf)),
                vceqq_u8(x, v_cr),
            )
        }))
    }
}

#[cfg(all(
    target_arch = "aarch64",
    target_feature = "neon",
    target_endian = "little"
))]
#[inline]
fn quote_byte_mask(block: &[u8; 64]) -> u64 {
    use std::arch::aarch64::*;
    unsafe {
        let v_quote = vdupq_n_u8(b'"');
        let bytes: [_; 4] = std::array::from_fn(|i| vld1q_u8(block.as_ptr().add(i * 16)));
        pack_byte_mask(bytes.map(|x| vceqq_u8(x, v_quote)))
    }
}

#[cfg(all(
    target_arch = "aarch64",
    target_feature = "neon",
    target_endian = "little"
))]
#[inline]
fn classify_window(block: &[u8; 64], delim: u8) -> (u64, u64) {
    use std::arch::aarch64::*;

    // Each 16-byte load is inside the window. Pairwise sums pack the selected
    // weights in each eight lanes into one byte of the result.
    unsafe {
        let v_quote = vdupq_n_u8(b'"');
        let v_cr = vdupq_n_u8(b'\r');
        let v_lf = vdupq_n_u8(b'\n');
        let v_delim = vdupq_n_u8(delim);
        let bytes: [_; 4] = std::array::from_fn(|i| vld1q_u8(block.as_ptr().add(i * 16)));
        let quotes = pack_byte_mask(bytes.map(|x| vceqq_u8(x, v_quote)));
        let separators = pack_byte_mask(bytes.map(|x| {
            vorrq_u8(
                vorrq_u8(vceqq_u8(x, v_cr), vceqq_u8(x, v_lf)),
                vceqq_u8(x, v_delim),
            )
        }));
        (quotes, separators)
    }
}

#[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
#[inline]
fn unquoted_lf_mask(block: &[u8; 64], delim: u8) -> u64 {
    use std::arch::x86_64::*;
    unsafe {
        let v_delim = _mm256_set1_epi8(delim as i8);
        let v_lf = _mm256_set1_epi8(b'\n' as i8);
        let a = _mm256_loadu_si256(block.as_ptr().cast());
        let b = _mm256_loadu_si256(block.as_ptr().add(32).cast());
        let ma = _mm256_movemask_epi8(_mm256_or_si256(
            _mm256_cmpeq_epi8(a, v_delim),
            _mm256_cmpeq_epi8(a, v_lf),
        )) as u32 as u64;
        let mb = _mm256_movemask_epi8(_mm256_or_si256(
            _mm256_cmpeq_epi8(b, v_delim),
            _mm256_cmpeq_epi8(b, v_lf),
        )) as u32 as u64;
        ma | (mb << 32)
    }
}

#[cfg(all(target_arch = "x86_64", not(target_feature = "avx2")))]
#[inline]
fn unquoted_lf_mask(block: &[u8; 64], delim: u8) -> u64 {
    use std::arch::x86_64::*;
    unsafe {
        let v_delim = _mm_set1_epi8(delim as i8);
        let v_lf = _mm_set1_epi8(b'\n' as i8);
        let mut mask = 0u64;
        for i in 0..4 {
            let v = _mm_loadu_si128(block.as_ptr().add(i * 16).cast());
            let m = _mm_movemask_epi8(_mm_or_si128(
                _mm_cmpeq_epi8(v, v_delim),
                _mm_cmpeq_epi8(v, v_lf),
            )) as u32 as u64;
            mask |= m << (i * 16);
        }
        mask
    }
}

#[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
#[inline]
fn unquoted_std_mask(block: &[u8; 64], delim: u8) -> u64 {
    use std::arch::x86_64::*;
    unsafe {
        let v_delim = _mm256_set1_epi8(delim as i8);
        let v_lf = _mm256_set1_epi8(b'\n' as i8);
        let v_cr = _mm256_set1_epi8(b'\r' as i8);
        let a = _mm256_loadu_si256(block.as_ptr().cast());
        let b = _mm256_loadu_si256(block.as_ptr().add(32).cast());
        let ma = _mm256_movemask_epi8(_mm256_or_si256(
            _mm256_or_si256(_mm256_cmpeq_epi8(a, v_delim), _mm256_cmpeq_epi8(a, v_lf)),
            _mm256_cmpeq_epi8(a, v_cr),
        )) as u32 as u64;
        let mb = _mm256_movemask_epi8(_mm256_or_si256(
            _mm256_or_si256(_mm256_cmpeq_epi8(b, v_delim), _mm256_cmpeq_epi8(b, v_lf)),
            _mm256_cmpeq_epi8(b, v_cr),
        )) as u32 as u64;
        ma | (mb << 32)
    }
}

#[cfg(all(target_arch = "x86_64", not(target_feature = "avx2")))]
#[inline]
fn unquoted_std_mask(block: &[u8; 64], delim: u8) -> u64 {
    use std::arch::x86_64::*;
    unsafe {
        let v_delim = _mm_set1_epi8(delim as i8);
        let v_lf = _mm_set1_epi8(b'\n' as i8);
        let v_cr = _mm_set1_epi8(b'\r' as i8);
        let mut mask = 0u64;
        for i in 0..4 {
            let v = _mm_loadu_si128(block.as_ptr().add(i * 16).cast());
            let m = _mm_movemask_epi8(_mm_or_si128(
                _mm_or_si128(_mm_cmpeq_epi8(v, v_delim), _mm_cmpeq_epi8(v, v_lf)),
                _mm_cmpeq_epi8(v, v_cr),
            )) as u32 as u64;
            mask |= m << (i * 16);
        }
        mask
    }
}

#[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
#[inline]
fn quote_byte_mask(block: &[u8; 64]) -> u64 {
    use std::arch::x86_64::*;
    unsafe {
        let v_q = _mm256_set1_epi8(b'"' as i8);
        let a = _mm256_loadu_si256(block.as_ptr().cast());
        let b = _mm256_loadu_si256(block.as_ptr().add(32).cast());
        let qa = _mm256_movemask_epi8(_mm256_cmpeq_epi8(a, v_q)) as u32 as u64;
        let qb = _mm256_movemask_epi8(_mm256_cmpeq_epi8(b, v_q)) as u32 as u64;
        qa | (qb << 32)
    }
}

#[cfg(all(target_arch = "x86_64", not(target_feature = "avx2")))]
#[inline]
fn quote_byte_mask(block: &[u8; 64]) -> u64 {
    use std::arch::x86_64::*;
    unsafe {
        let v_q = _mm_set1_epi8(b'"' as i8);
        let mut quotes = 0u64;
        for i in 0..4 {
            let v = _mm_loadu_si128(block.as_ptr().add(i * 16).cast());
            let q = _mm_movemask_epi8(_mm_cmpeq_epi8(v, v_q)) as u32 as u64;
            quotes |= q << (i * 16);
        }
        quotes
    }
}

#[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
#[inline]
fn classify_window(block: &[u8; 64], delim: u8) -> (u64, u64) {
    use std::arch::x86_64::*;
    unsafe {
        let v_q = _mm256_set1_epi8(b'"' as i8);
        let v_d = _mm256_set1_epi8(delim as i8);
        let v_lf = _mm256_set1_epi8(b'\n' as i8);
        let v_cr = _mm256_set1_epi8(b'\r' as i8);
        let a = _mm256_loadu_si256(block.as_ptr().cast());
        let b = _mm256_loadu_si256(block.as_ptr().add(32).cast());
        let qa = _mm256_movemask_epi8(_mm256_cmpeq_epi8(a, v_q)) as u32 as u64;
        let qb = _mm256_movemask_epi8(_mm256_cmpeq_epi8(b, v_q)) as u32 as u64;
        let sa = _mm256_movemask_epi8(_mm256_or_si256(
            _mm256_or_si256(_mm256_cmpeq_epi8(a, v_cr), _mm256_cmpeq_epi8(a, v_lf)),
            _mm256_cmpeq_epi8(a, v_d),
        )) as u32 as u64;
        let sb = _mm256_movemask_epi8(_mm256_or_si256(
            _mm256_or_si256(_mm256_cmpeq_epi8(b, v_cr), _mm256_cmpeq_epi8(b, v_lf)),
            _mm256_cmpeq_epi8(b, v_d),
        )) as u32 as u64;
        (qa | (qb << 32), sa | (sb << 32))
    }
}

#[cfg(all(target_arch = "x86_64", not(target_feature = "avx2")))]
#[inline]
fn classify_window(block: &[u8; 64], delim: u8) -> (u64, u64) {
    use std::arch::x86_64::*;
    unsafe {
        let v_q = _mm_set1_epi8(b'"' as i8);
        let v_d = _mm_set1_epi8(delim as i8);
        let v_lf = _mm_set1_epi8(b'\n' as i8);
        let v_cr = _mm_set1_epi8(b'\r' as i8);
        let mut quotes = 0u64;
        let mut separators = 0u64;
        for i in 0..4 {
            let v = _mm_loadu_si128(block.as_ptr().add(i * 16).cast());
            let q = _mm_movemask_epi8(_mm_cmpeq_epi8(v, v_q)) as u32 as u64;
            let s = _mm_movemask_epi8(_mm_or_si128(
                _mm_or_si128(_mm_cmpeq_epi8(v, v_cr), _mm_cmpeq_epi8(v, v_lf)),
                _mm_cmpeq_epi8(v, v_d),
            )) as u32 as u64;
            quotes |= q << (i * 16);
            separators |= s << (i * 16);
        }
        (quotes, separators)
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn unquoted_lf_mask(block: &[u8; 64], delim: u8) -> u64 {
    use core::arch::wasm32::*;
    unsafe {
        let v_delim = u8x16_splat(delim);
        let v_lf = u8x16_splat(b'\n');
        let mut mask = 0u64;
        for i in 0..4 {
            let v = v128_load(block.as_ptr().add(i * 16).cast());
            let m = u8x16_bitmask(v128_or(u8x16_eq(v, v_delim), u8x16_eq(v, v_lf))) as u64;
            mask |= m << (i * 16);
        }
        mask
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn unquoted_std_mask(block: &[u8; 64], delim: u8) -> u64 {
    use core::arch::wasm32::*;
    unsafe {
        let v_delim = u8x16_splat(delim);
        let v_lf = u8x16_splat(b'\n');
        let v_cr = u8x16_splat(b'\r');
        let mut mask = 0u64;
        for i in 0..4 {
            let v = v128_load(block.as_ptr().add(i * 16).cast());
            let m = u8x16_bitmask(v128_or(
                v128_or(u8x16_eq(v, v_delim), u8x16_eq(v, v_lf)),
                u8x16_eq(v, v_cr),
            )) as u64;
            mask |= m << (i * 16);
        }
        mask
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn quote_byte_mask(block: &[u8; 64]) -> u64 {
    use core::arch::wasm32::*;
    unsafe {
        let v_q = u8x16_splat(b'"');
        let mut quotes = 0u64;
        for i in 0..4 {
            let v = v128_load(block.as_ptr().add(i * 16).cast());
            let q = u8x16_bitmask(u8x16_eq(v, v_q)) as u64;
            quotes |= q << (i * 16);
        }
        quotes
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn classify_window(block: &[u8; 64], delim: u8) -> (u64, u64) {
    use core::arch::wasm32::*;
    unsafe {
        let v_q = u8x16_splat(b'"');
        let v_d = u8x16_splat(delim);
        let v_lf = u8x16_splat(b'\n');
        let v_cr = u8x16_splat(b'\r');
        let mut quotes = 0u64;
        let mut separators = 0u64;
        for i in 0..4 {
            let v = v128_load(block.as_ptr().add(i * 16).cast());
            let q = u8x16_bitmask(u8x16_eq(v, v_q)) as u64;
            let s = u8x16_bitmask(v128_or(
                v128_or(u8x16_eq(v, v_cr), u8x16_eq(v, v_lf)),
                u8x16_eq(v, v_d),
            )) as u64;
            quotes |= q << (i * 16);
            separators |= s << (i * 16);
        }
        (quotes, separators)
    }
}

#[cfg(not(any(
    all(
        target_arch = "aarch64",
        target_feature = "neon",
        target_endian = "little"
    ),
    target_arch = "x86_64",
    all(target_arch = "wasm32", target_feature = "simd128")
)))]
#[inline]
fn classify_window(_block: &[u8; 64], _delim: u8) -> (u64, u64) {
    // Leave other architectures on the existing memchr dispatch.
    (0, 0)
}

#[inline(never)]
fn scan_general<S: RowSink, const KEEP_EMPTY: bool>(
    data: &[u8],
    delim: &[u8],
    nl: &[u8],
    delim_len: usize,
    nl_len: usize,
    standard_newline: bool,
    sink: &mut S,
) -> Result<(), S::Error> {
    let len = data.len();
    let delim0 = delim[0];
    let nl0 = nl[0];
    let std_single_delim =
        standard_newline && delim_len == 1 && delim0 != b'"' && delim0 != b'\n' && delim0 != b'\r';
    let mut pos = 0usize;
    let mut scratch: Vec<u8> = Vec::with_capacity(256);
    let mut canonical = CanonicalFields::default();
    let mut quotes = QuoteMask::default();

    while pos < len {
        if standard_newline {
            let ch = data[pos];
            if ch == b'\n' {
                pos += 1;
                if KEEP_EMPTY {
                    sink.begin_row()?;
                    if sink.end_row(0)? == Control::Stop {
                        break;
                    }
                }
                continue;
            }
            if ch == b'\r' {
                pos += if pos + 1 < len && data[pos + 1] == b'\n' {
                    2
                } else {
                    1
                };
                if KEEP_EMPTY {
                    sink.begin_row()?;
                    if sink.end_row(0)? == Control::Stop {
                        break;
                    }
                }
                continue;
            }
        } else if data[pos..].starts_with(nl) {
            pos += nl_len;
            if KEEP_EMPTY {
                sink.begin_row()?;
                if sink.end_row(0)? == Control::Stop {
                    break;
                }
            }
            continue;
        }

        let row_start = pos;
        sink.begin_row()?;
        let need_hdr = sink.need_header();
        let mut col = 0usize;

        loop {
            let keep = need_hdr || sink.keep_col(col);
            let quoted = data[pos] == b'"';
            let mut hit_eol = false;
            let mut hit_eof = false;

            if std_single_delim && let Some(hit) = canonical.next(data, pos, delim0) {
                if keep {
                    let trim = usize::from(quoted);
                    sink.cell(col, &data[pos + trim..hit - trim], quoted)?;
                }
                let ch = data[hit];
                hit_eol = ch != delim0;
                pos = hit + 1 + usize::from(ch == b'\r' && data.get(hit + 1) == Some(&b'\n'));
            } else if quoted {
                pos += 1;
                let content_start = pos;
                let content_end;
                let mut has_escaped = false;

                if keep {
                    scratch.clear();
                }

                let mut seg_start = pos;
                loop {
                    match quotes.next(data, pos) {
                        Some(q) => {
                            if q + 1 < len && data[q + 1] == b'"' {
                                if keep {
                                    let seg = &data[seg_start..q + 1];
                                    let seg_len = seg.len();
                                    let cur = scratch.len();
                                    if scratch.capacity() - cur < seg_len {
                                        scratch.reserve(seg_len.max(64));
                                    }
                                    unsafe {
                                        std::ptr::copy_nonoverlapping(
                                            seg.as_ptr(),
                                            scratch.as_mut_ptr().add(cur),
                                            seg_len,
                                        );
                                        scratch.set_len(cur + seg_len);
                                    }
                                }
                                quotes.skip_if_at(q + 1);
                                has_escaped = true;
                                pos = q + 2;
                                seg_start = pos;
                            } else {
                                content_end = q;
                                if has_escaped && keep {
                                    let seg = &data[seg_start..q];
                                    let seg_len = seg.len();
                                    let cur = scratch.len();
                                    if scratch.capacity() - cur < seg_len {
                                        scratch.reserve(seg_len);
                                    }
                                    unsafe {
                                        std::ptr::copy_nonoverlapping(
                                            seg.as_ptr(),
                                            scratch.as_mut_ptr().add(cur),
                                            seg_len,
                                        );
                                        scratch.set_len(cur + seg_len);
                                    }
                                }
                                pos = q + 1;
                                break;
                            }
                        }
                        None => {
                            sink.unclosed_quote();
                            content_end = len;
                            if has_escaped && keep {
                                scratch.extend_from_slice(&data[seg_start..len]);
                            }
                            pos = len;
                            break;
                        }
                    }
                }

                // Fast path: well-formed quoted cell immediately followed by delim/EOL/EOF.
                let tail_start = pos;
                let cell_end = if std_single_delim {
                    if pos >= len {
                        hit_eof = true;
                        pos
                    } else {
                        let b = data[pos];
                        if b == delim0 {
                            pos += 1;
                            tail_start
                        } else if b == b'\n' {
                            pos += 1;
                            hit_eol = true;
                            tail_start
                        } else if b == b'\r' {
                            pos += 1 + usize::from(pos + 1 < len && data[pos + 1] == b'\n');
                            hit_eol = true;
                            tail_start
                        } else {
                            find_separator(
                                data,
                                &mut pos,
                                delim,
                                nl,
                                delim_len,
                                nl_len,
                                delim0,
                                nl0,
                                standard_newline,
                                std_single_delim,
                                &mut hit_eol,
                                &mut hit_eof,
                            )
                        }
                    }
                } else {
                    find_separator(
                        data,
                        &mut pos,
                        delim,
                        nl,
                        delim_len,
                        nl_len,
                        delim0,
                        nl0,
                        standard_newline,
                        std_single_delim,
                        &mut hit_eol,
                        &mut hit_eof,
                    )
                };

                if keep {
                    if !has_escaped && tail_start == cell_end {
                        sink.cell(col, &data[content_start..content_end], true)?;
                    } else {
                        if !has_escaped {
                            scratch.extend_from_slice(&data[content_start..content_end]);
                        }
                        if tail_start < cell_end {
                            scratch.extend_from_slice(&data[tail_start..cell_end]);
                        }
                        sink.cell(col, &scratch, true)?;
                    }
                }
            } else {
                let start = pos;
                let cell_end = find_separator(
                    data,
                    &mut pos,
                    delim,
                    nl,
                    delim_len,
                    nl_len,
                    delim0,
                    nl0,
                    standard_newline,
                    std_single_delim,
                    &mut hit_eol,
                    &mut hit_eof,
                );
                if keep {
                    sink.cell(col, &data[start..cell_end], false)?;
                }
            }

            col += 1;
            if hit_eol || hit_eof {
                break;
            }
            if pos == len {
                if need_hdr || sink.keep_col(col) {
                    sink.cell(col, b"", false)?;
                }
                col += 1;
                break;
            }
        }

        if KEEP_EMPTY {
            sink.count_embedded_lines(&data[row_start..pos]);
        }
        if sink.end_row(col)? == Control::Stop {
            break;
        }
    }

    Ok(())
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn find_separator(
    data: &[u8],
    pos: &mut usize,
    delim: &[u8],
    nl: &[u8],
    delim_len: usize,
    nl_len: usize,
    delim0: u8,
    nl0: u8,
    standard_newline: bool,
    std_single_delim: bool,
    hit_eol: &mut bool,
    hit_eof: &mut bool,
) -> usize {
    let len = data.len();
    let cur = *pos;
    if cur >= len {
        *hit_eof = true;
        return len;
    }

    if std_single_delim {
        match memchr::memchr3(delim0, b'\n', b'\r', &data[cur..]) {
            Some(rel) => {
                let hit = cur + rel;
                let b = data[hit];
                if b == delim0 {
                    *pos = hit + 1;
                } else {
                    *pos = hit
                        + if b == b'\r' && hit + 1 < len && data[hit + 1] == b'\n' {
                            2
                        } else {
                            1
                        };
                    *hit_eol = true;
                }
                return hit;
            }
            None => {
                *pos = len;
                *hit_eof = true;
                return len;
            }
        }
    }

    let mut i = cur;
    while i < len {
        let ch = data[i];
        if ch == delim0 && (delim_len == 1 || data[i..].starts_with(delim)) {
            *pos = i + delim_len;
            return i;
        }
        if standard_newline {
            if ch == b'\n' || ch == b'\r' {
                *pos = i + if ch == b'\r' && i + 1 < len && data[i + 1] == b'\n' {
                    2
                } else {
                    1
                };
                *hit_eol = true;
                return i;
            }
        } else if ch == nl0 && data[i..].starts_with(nl) {
            *pos = i + nl_len;
            *hit_eol = true;
            return i;
        }
        i += 1;
    }

    *pos = len;
    *hit_eof = true;
    len
}

const STREAM_DETECT_MIN_BYTES: usize = 4096;

/// Incremental byte stream splitter that yields slices containing only complete physical records
/// (respecting quoted fields, `""` escapes, `\r\n`, BOM, `skip`, and auto-detection across arbitrary chunk splits).
pub struct StreamSplitter {
    bom_checked: bool,
    bom_buf: [u8; 3],
    bom_len: usize,
    skip_remaining: usize,
    skip_in_quote: bool,
    skip_pending_cr: bool,
    skip_tail: Vec<u8>,
    delimiter: Option<Vec<u8>>,
    newline: Option<Vec<u8>>,
    standard_newline: bool,
    buf: Vec<u8>,
    scan_pos: usize,
    in_quote: bool,
    at_field_start: bool,
    seen_content: bool,
    preserve_empty: bool,
}

impl StreamSplitter {
    pub fn new(skip: usize, delimiter: Option<&[u8]>, newline: Option<&[u8]>) -> Self {
        let standard_newline = newline
            .map(|n| n == b"\r\n" || n == b"\n" || n == b"\r")
            .unwrap_or(true);
        Self {
            bom_checked: false,
            bom_buf: [0; 3],
            bom_len: 0,
            skip_remaining: skip,
            skip_in_quote: false,
            skip_pending_cr: false,
            skip_tail: Vec::new(),
            delimiter: delimiter.map(|d| d.to_vec()),
            newline: newline.map(|n| n.to_vec()),
            standard_newline,
            buf: Vec::new(),
            scan_pos: 0,
            in_quote: false,
            at_field_start: true,
            seen_content: false,
            preserve_empty: false,
        }
    }

    pub fn with_stdlib_compat(mut self, preserve_empty: bool, strip_bom: bool) -> Self {
        self.preserve_empty = preserve_empty;
        if !strip_bom {
            self.bom_checked = true;
        }
        self
    }

    #[inline]
    pub fn resolved_config(&self) -> Option<ScanConfig<'_>> {
        match (&self.delimiter, &self.newline) {
            (Some(d), Some(n)) => Some(ScanConfig::new(d, n)),
            _ => None,
        }
    }

    fn consume_bom<'a>(&mut self, mut chunk: &'a [u8]) -> &'a [u8] {
        if self.bom_checked {
            return chunk;
        }
        let need = 3 - self.bom_len;
        let take = need.min(chunk.len());
        self.bom_buf[self.bom_len..self.bom_len + take].copy_from_slice(&chunk[..take]);
        self.bom_len += take;
        chunk = &chunk[take..];

        let expected = [0xEF, 0xBB, 0xBF];
        if self.bom_buf[..self.bom_len] != expected[..self.bom_len] {
            self.bom_checked = true;
            let prefix = self.bom_buf[..self.bom_len].to_vec();
            self.push_post_bom(&prefix);
            return chunk;
        }

        if self.bom_len == 3 {
            self.bom_checked = true;
            // Stripped full BOM!
        }
        chunk
    }

    fn push_post_bom(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        if self.skip_remaining > 0 || self.skip_pending_cr {
            let nl = self.newline.as_deref();
            let mut combined;
            let input = if self.skip_tail.is_empty() {
                bytes
            } else {
                combined = std::mem::take(&mut self.skip_tail);
                combined.extend_from_slice(bytes);
                &combined
            };
            let res = skip_rows_stream(
                input,
                self.skip_remaining,
                self.skip_in_quote,
                self.skip_pending_cr,
                nl,
                true,
            );
            self.skip_remaining = res.remaining;
            self.skip_in_quote = res.in_quote;
            self.skip_pending_cr = res.pending_cr;
            let rest = &input[res.offset..];
            if self.skip_remaining > 0 {
                if !rest.is_empty() {
                    self.skip_tail.extend_from_slice(rest);
                }
                return;
            }
            if rest.is_empty() {
                return;
            }
            self.buf.extend_from_slice(rest);
            return;
        }
        self.buf.extend_from_slice(bytes);
    }

    /// Feed a chunk and invoke `sink` on all newly completed CSV records.
    pub fn push_chunk<S: RowSink>(&mut self, chunk: &[u8], sink: &mut S) -> Result<(), S::Error> {
        let rest = self.consume_bom(chunk);
        self.push_post_bom(rest);
        if self.skip_remaining > 0 || self.skip_pending_cr {
            return Ok(());
        }

        if !self.seen_content && !self.preserve_empty {
            if is_blank_ws(&self.buf) {
                return Ok(());
            }
            self.seen_content = true;
        }

        if self.delimiter.is_none() || self.newline.is_none() {
            let content_start = self
                .buf
                .iter()
                .position(|&b| b != b'\r' && b != b'\n')
                .unwrap_or(self.buf.len());
            if self.buf.len() - content_start < STREAM_DETECT_MIN_BYTES {
                return Ok(());
            }
        }

        self.ensure_detected();
        self.drain_complete(false, sink)
    }

    /// Flush remaining buffered bytes at EOF.
    pub fn finish<S: RowSink>(&mut self, sink: &mut S) -> Result<(), S::Error> {
        if !self.bom_checked {
            self.bom_checked = true;
            if self.bom_len > 0 {
                let prefix = self.bom_buf[..self.bom_len].to_vec();
                self.bom_len = 0;
                if prefix.len() < 3 || prefix != [0xEF, 0xBB, 0xBF][..prefix.len()] {
                    self.push_post_bom(&prefix);
                }
            }
        }
        if self.skip_remaining > 0 || self.buf.is_empty() {
            return Ok(());
        }
        self.ensure_detected();
        self.drain_complete(true, sink)
    }

    fn ensure_detected(&mut self) {
        if self.newline.is_none() {
            let nl = detect_newline(&self.buf).as_bytes().to_vec();
            self.standard_newline = nl == b"\r\n" || nl == b"\n" || nl == b"\r";
            self.newline = Some(nl);
        }
        if self.delimiter.is_none() {
            let delim = detect_delimiter(&self.buf).as_bytes().to_vec();
            self.delimiter = Some(delim);
        }
    }

    fn drain_complete<S: RowSink>(&mut self, eof: bool, sink: &mut S) -> Result<(), S::Error> {
        if !self.seen_content && !self.preserve_empty {
            if is_blank_ws(&self.buf) {
                if eof {
                    self.buf.clear();
                    self.scan_pos = 0;
                }
                return Ok(());
            }
            self.seen_content = true;
        }

        if eof {
            let cfg = self.resolved_config().unwrap();
            let res = if self.preserve_empty {
                sink.scan_complete_keep_empty(&self.buf, cfg)
            } else {
                sink.scan_complete(&self.buf, cfg)
            };
            self.buf.clear();
            self.scan_pos = 0;
            return res;
        }

        if self.scan_pos == 0 && !self.in_quote && self.at_field_start {
            let consumed = sink.scan_prefix(&self.buf, self.resolved_config().unwrap())?;
            if consumed != 0 {
                self.buf.drain(..consumed);
                if memchr::memchr2(b'\r', b'\n', &self.buf).is_none() {
                    return Ok(());
                }
            }
        }

        let complete_end = self.find_complete_end();
        if complete_end > 0 {
            let cfg = self.resolved_config().unwrap();
            if self.preserve_empty {
                sink.scan_complete_keep_empty(&self.buf[..complete_end], cfg)?;
            } else {
                sink.scan_complete(&self.buf[..complete_end], cfg)?;
            }
            self.buf.drain(..complete_end);
            self.scan_pos -= complete_end;
        }
        Ok(())
    }

    /// Try the last physical newline first. Only quoted fields can make it
    /// part of a record, so the usual path needn't visit every delimiter.
    fn last_standard_record(&self, delim: u8) -> Option<usize> {
        let buf = &self.buf;
        if self.scan_pos != 0 || self.in_quote || !self.at_field_start || buf.len() < 4096 {
            return None;
        }
        // A final CR might be the first byte of a CRLF split between chunks.
        let complete = buf.strip_suffix(b"\r").unwrap_or(buf);
        let end = memchr::memrchr2(b'\r', b'\n', complete)? + 1;
        let Some(last_quote) = memchr::memrchr(b'"', &buf[..end]) else {
            return Some(end);
        };
        // After ordinary field text this last quote can only be literal or
        // closing. An escaped quote would have an adjacent quote on one side.
        if last_quote > 0 {
            let prev = buf[last_quote - 1];
            if prev != delim && !matches!(prev, b'"' | b'\r' | b'\n') {
                return Some(end);
            }
        }
        let mut in_quote = false;
        let mut escaped = None;
        for q in memchr::memchr_iter(b'"', &buf[..end]) {
            if escaped == Some(q) {
                escaped = None;
            } else if in_quote {
                if buf[q + 1] == b'"' {
                    escaped = Some(q + 1);
                } else {
                    in_quote = false;
                }
            } else if q == 0 || matches!(buf[q - 1], b'\n' | b'\r') || buf[q - 1] == delim {
                in_quote = true;
            }
        }
        (!in_quote).then_some(end)
    }

    fn find_complete_end(&mut self) -> usize {
        let buf = &self.buf;
        let len = buf.len();
        let delim = self.delimiter.as_deref().unwrap();
        let nl = self.newline.as_deref().unwrap();
        let delim_len = delim.len();
        let nl_len = nl.len();
        let delim0 = delim[0];
        let nl0 = nl[0];
        let std_nl = self.standard_newline;
        let std_single_delim =
            std_nl && delim_len == 1 && delim0 != b'"' && delim0 != b'\n' && delim0 != b'\r';

        if std_single_delim && let Some(end) = self.last_standard_record(delim0) {
            self.scan_pos = end;
            self.in_quote = false;
            self.at_field_start = true;
            return end;
        }

        let mut i = self.scan_pos;
        let mut end = 0usize;

        while i < len {
            if self.in_quote {
                match memchr::memchr(b'"', &buf[i..]) {
                    Some(rel) => {
                        let q = i + rel;
                        if q + 1 == len {
                            // Need next chunk to distinguish `""` vs closing quote.
                            i = q;
                            break;
                        }
                        if buf[q + 1] == b'"' {
                            i = q + 2;
                        } else {
                            self.in_quote = false;
                            self.at_field_start = false;
                            i = q + 1;
                        }
                    }
                    None => {
                        i = len;
                        break;
                    }
                }
                continue;
            }

            if std_single_delim && self.at_field_start && buf[i] == b'"' {
                self.in_quote = true;
                self.at_field_start = false;
                i += 1;
                continue;
            }

            if std_single_delim {
                // Fast scan until next delim, CR, or LF.
                let hit = memchr::memchr3(delim0, b'\n', b'\r', &buf[i..]).map(|r| i + r);
                match hit {
                    Some(h) => {
                        // Check if a quote appeared at field start before `h` when `self.at_field_start`?
                        // If `self.at_field_start`, we already checked `buf[i] == b'"'` above,
                        // and `buf[i]` was NOT `"`, so no quote inside this unquoted field can start a quote!
                        let ch = buf[h];
                        if ch == delim0 {
                            self.at_field_start = true;
                            i = h + 1;
                        } else if ch == b'\r' {
                            if h + 1 == len {
                                self.at_field_start = false;
                                i = h;
                                break;
                            }
                            i = h + if buf[h + 1] == b'\n' { 2 } else { 1 };
                            end = i;
                            self.at_field_start = true;
                        } else {
                            // b'\n'
                            i = h + 1;
                            end = i;
                            self.at_field_start = true;
                        }
                    }
                    None => {
                        self.at_field_start = false;
                        i = len;
                        break;
                    }
                }
                continue;
            }

            // General multi-byte delim or custom newline branch
            let ch = buf[i];
            if ch == b'"' {
                if self.at_field_start {
                    self.in_quote = true;
                }
                self.at_field_start = false;
                i += 1;
            } else if std_nl && (ch == b'\n' || ch == b'\r') {
                if ch == b'\r' && i + 1 == len {
                    break;
                }
                i += if ch == b'\r' && buf[i + 1] == b'\n' {
                    2
                } else {
                    1
                };
                end = i;
                self.at_field_start = true;
            } else if !std_nl && ch == nl0 && i + nl_len > len {
                break;
            } else if !std_nl && buf[i..].starts_with(nl) {
                i += nl_len;
                end = i;
                self.at_field_start = true;
            } else if ch == delim0 && i + delim_len > len {
                break;
            } else if buf[i..].starts_with(delim) {
                i += delim_len;
                self.at_field_start = true;
            } else {
                self.at_field_start = false;
                i += 1;
            }
        }

        self.scan_pos = i;
        end
    }
}

/// Whole-input convenience helper: strips BOM, handles `skip`, detects newline/delimiter,
/// checks blank input, and runs `scan_csv`.
pub fn parse_whole_bytes<'a, S: RowSink>(
    raw: &'a [u8],
    skip: usize,
    delimiter: Option<&'a [u8]>,
    newline: Option<&'a [u8]>,
    sink: &mut S,
) -> Result<(bool, &'a [u8]), S::Error> {
    let mut data = strip_bom(raw);
    if skip > 0 {
        let res = skip_rows(data, skip, false, false, newline);
        data = &data[res.offset..];
    }
    if is_blank_ws(data) {
        return Ok((true, data));
    }
    let nl = match newline {
        Some(n) if !n.is_empty() => n,
        _ => detect_newline(data).as_bytes(),
    };
    let delim = match delimiter {
        Some(d) if !d.is_empty() => d,
        _ => detect_delimiter(data).as_bytes(),
    };
    scan_csv(data, ScanConfig::new(delim, nl), sink)?;
    Ok((false, data))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct VecSink {
        rows: Vec<Vec<(Vec<u8>, bool)>>,
        cur: Vec<(Vec<u8>, bool)>,
    }

    impl VecSink {
        fn new() -> Self {
            Self {
                rows: Vec::new(),
                cur: Vec::new(),
            }
        }
    }

    impl RowSink for VecSink {
        type Error = ();
        fn need_header(&self) -> bool {
            false
        }
        fn keep_col(&self, _col: usize) -> bool {
            true
        }
        fn max_keep_col(&self) -> Option<usize> {
            None
        }
        fn begin_row(&mut self) -> Result<(), ()> {
            self.cur.clear();
            Ok(())
        }
        fn cell(&mut self, _col: usize, bytes: &[u8], quoted: bool) -> Result<(), ()> {
            self.cur.push((bytes.to_vec(), quoted));
            Ok(())
        }
        fn end_row(&mut self, _cols_seen: usize) -> Result<Control, ()> {
            self.rows.push(std::mem::take(&mut self.cur));
            Ok(Control::Continue)
        }
    }

    #[test]
    fn prefix_xor_matches_scalar_exhaustively() {
        let mut cases = vec![
            0u64,
            1,
            2,
            1 << 63,
            !0u64,
            0x5555_5555_5555_5555,
            0xaaaa_aaaa_aaaa_aaaa,
            0x0101_0101_0101_0101,
            0x8000_0000_0000_0001,
        ];
        for bit in 0..64 {
            cases.push(1u64 << bit);
        }
        let mut rng: u64 = 0xdead_beef_cafe_babe;
        for _ in 0..10_000 {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            cases.push(rng);
        }
        for mask in cases {
            assert_eq!(
                prefix_xor(mask),
                prefix_xor_scalar(mask),
                "prefix_xor mismatch for {mask:#018x}"
            );
        }
    }

    #[test]
    fn mixed_fields_at_every_window_alignment() {
        let quoted = |s: &[u8]| (s.to_vec(), true);
        let raw = |s: &[u8]| (s.to_vec(), false);
        for padding in 0..64 {
            let mut input = vec![b'x'; padding];
            input.extend_from_slice(
                b",\"inside,\r\nquotes\",\"\",plain,\"a\"\"b\",\"close\"tail,x\"y\r\n\r\n",
            );
            input.extend_from_slice(b",,\"ab\",\n");
            input.extend_from_slice(&[b'y'; 67]);
            input.extend_from_slice(b",\"unterminated\n");
            let mut sink = VecSink::new();
            scan_csv_keep_empty(&input, ScanConfig::new(b",", b"\n"), &mut sink).unwrap();
            assert_eq!(
                sink.rows,
                vec![
                    vec![
                        raw(&input[..padding]),
                        quoted(b"inside,\r\nquotes"),
                        quoted(b""),
                        raw(b"plain"),
                        quoted(b"a\"b"),
                        quoted(b"closetail"),
                        raw(b"x\"y"),
                    ],
                    vec![],
                    vec![raw(b""), raw(b""), quoted(b"ab"), raw(b"")],
                    vec![raw(&[b'y'; 67]), quoted(b"unterminated\n")],
                ],
                "field start offset {padding}"
            );
        }
    }

    #[test]
    fn test_scanner_quote_torture_and_streaming() {
        let csv = b"\xef\xbb\xbfa,b,c\r\n1,\"hello \"\"world\"\"\",\"line1\r\nline2\"\r\n2,foo\"bar,\"x\"y\r\n3,,\r\n4,";
        let mut whole = VecSink::new();
        parse_whole_bytes(csv, 0, None, None, &mut whole).unwrap();

        let mut stream_sink = VecSink::new();
        let mut splitter = StreamSplitter::new(0, None, None);
        for chunk in csv.chunks(1) {
            splitter.push_chunk(chunk, &mut stream_sink).unwrap();
        }
        splitter.finish(&mut stream_sink).unwrap();

        assert_eq!(whole.rows, stream_sink.rows);
        assert_eq!(whole.rows.len(), 5);
        assert_eq!(whole.rows[1][1], (b"hello \"world\"".to_vec(), true));
        assert_eq!(whole.rows[1][2], (b"line1\r\nline2".to_vec(), true));
        assert_eq!(whole.rows[2][1], (b"foo\"bar".to_vec(), false));
        assert_eq!(whole.rows[2][2], (b"xy".to_vec(), true));
        assert_eq!(
            whole.rows[4],
            vec![(b"4".to_vec(), false), (b"".to_vec(), false)]
        );
    }
}
