pub const CELL_DELIMITERS: [u8; 5] = *b",;\t|^";
const SAMPLE_BYTE_LIMIT: usize = 8192;
const SAMPLE_LINE_LIMIT: usize = 20;

#[inline]
pub fn strip_bom(bytes: &[u8]) -> &[u8] {
    if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
        &bytes[3..]
    } else {
        bytes
    }
}

#[inline]
pub fn is_blank_ws(bytes: &[u8]) -> bool {
    bytes.iter().all(|&b| b <= 32)
}

/// Quote-aware line delimiter detection matching `supacsv` (`\r\n`, `\r`, `\n`, defaulting to `\r\n`).
pub fn detect_newline(bytes: &[u8]) -> &'static str {
    let data = strip_bom(bytes);
    let limit = data.len().min(SAMPLE_BYTE_LIMIT);
    let mut in_quotes = false;
    let mut i = 0;

    while i < limit {
        let ch = data[i];
        if ch == b'"' {
            if in_quotes && i + 1 < limit && data[i + 1] == b'"' {
                i += 2;
                continue;
            }
            in_quotes = !in_quotes;
            i += 1;
            continue;
        }
        if !in_quotes {
            if ch == b'\r' {
                return if i + 1 < data.len() && data[i + 1] == b'\n' {
                    "\r\n"
                } else {
                    "\r"
                };
            }
            if ch == b'\n' {
                return "\n";
            }
        }
        i += 1;
    }

    "\r\n"
}

#[inline]
fn delim_slot(b: u8) -> usize {
    match b {
        b',' => 1,
        b';' => 2,
        b'\t' => 3,
        b'|' => 4,
        b'^' => 5,
        _ => 0,
    }
}

fn record_line(
    lines_seen: usize,
    line_counts: &[i32; 5],
    first_line_counts: &mut [i32; 5],
    consistent_lines: &mut [i32; 5],
) {
    if lines_seen == 0 {
        for k in 0..5 {
            let c = line_counts[k];
            first_line_counts[k] = c;
            if c > 0 {
                consistent_lines[k] = 1;
            }
        }
    } else {
        for k in 0..5 {
            let c = line_counts[k];
            if c > 0 && c == first_line_counts[k] {
                consistent_lines[k] += 1;
            }
        }
    }
}

/// Quote-aware delimiter detection among `,`, `;`, `\t`, `|`, `^`.
pub fn detect_delimiter(bytes: &[u8]) -> &'static str {
    let data = strip_bom(bytes);
    let start = data
        .iter()
        .position(|&b| b != b'\r' && b != b'\n')
        .unwrap_or(data.len());
    let data = &data[start..];
    let limit = data.len().min(SAMPLE_BYTE_LIMIT);
    let sample = &data[..limit];

    // If none of `;`, `\t`, `|`, `^` appear at all, comma is the only possible winner.
    if memchr::memchr3(b';', b'\t', b'|', sample).is_none()
        && memchr::memchr(b'^', sample).is_none()
    {
        return ",";
    }

    let mut totals = [0i32; 5];
    let mut line_counts = [0i32; 5];
    let mut first_line_counts = [0i32; 5];
    let mut consistent_lines = [0i32; 5];
    let mut in_quotes = false;
    let mut line_has_content = false;
    let mut lines_seen = 0usize;
    let mut i = 0usize;

    while i < limit {
        let ch = sample[i];
        if ch == b'"' {
            line_has_content = true;
            if in_quotes && i + 1 < limit && sample[i + 1] == b'"' {
                i += 2;
                continue;
            }
            in_quotes = !in_quotes;
            i += 1;
            continue;
        }
        if in_quotes || ch >= 128 {
            line_has_content = true;
            i += 1;
            continue;
        }

        let slot = delim_slot(ch);
        if slot != 0 {
            let idx = slot - 1;
            totals[idx] += 1;
            line_counts[idx] += 1;
            line_has_content = true;
        } else if ch == b'\r' || ch == b'\n' {
            if ch == b'\r' && i + 1 < limit && sample[i + 1] == b'\n' {
                i += 1;
            }
            if line_has_content {
                record_line(
                    lines_seen,
                    &line_counts,
                    &mut first_line_counts,
                    &mut consistent_lines,
                );
                lines_seen += 1;
                line_has_content = false;
            }
            line_counts = [0; 5];
            if lines_seen >= SAMPLE_LINE_LIMIT {
                break;
            }
        } else {
            line_has_content = true;
        }
        i += 1;
    }

    if lines_seen < SAMPLE_LINE_LIMIT && line_counts.iter().any(|&c| c > 0) {
        record_line(
            lines_seen,
            &line_counts,
            &mut first_line_counts,
            &mut consistent_lines,
        );
        lines_seen += 1;
    }

    let mut best_idx = 0usize;
    let mut best_score = -1i64;
    for (i, &total) in totals.iter().enumerate() {
        if total == 0 {
            continue;
        }
        let score = if lines_seen > 1 {
            (consistent_lines[i] as i64) * 1_000_000 + (total as i64)
        } else {
            total as i64
        };
        if score > best_score {
            best_score = score;
            best_idx = i;
        }
    }

    match CELL_DELIMITERS[best_idx] {
        b',' => ",",
        b';' => ";",
        b'\t' => "\t",
        b'|' => "|",
        b'^' => "^",
        _ => ",",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_detect_newline_and_delimiter() {
        assert_eq!(detect_newline(b"a,b\r\n1,2"), "\r\n");
        assert_eq!(detect_newline(b"a,b\n1,2"), "\n");
        assert_eq!(detect_newline(b"a,b\r1,2"), "\r");
        assert_eq!(detect_newline(b"\"a\nb\",c\r\n1,2"), "\r\n");
        assert_eq!(detect_delimiter(b"a;b\n1;2"), ";");
        assert_eq!(
            detect_delimiter(b"name;desc\n\"a\";\"1,2,3,4,5,6\"\n\"b\";\"1,2,3,4,5,6\""),
            ";"
        );
        assert_eq!(detect_delimiter(b"k\tv\nx\t1,2,3,4\ny\t5,6,7,8\n"), "\t");
    }
}
