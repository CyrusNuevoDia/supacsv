/// Quote-aware physical row skipper for `skip > 0`.
pub struct SkipResult {
    pub offset: usize,
    pub remaining: usize,
    pub in_quote: bool,
    pub pending_cr: bool,
}

#[inline]
fn is_standard_line(line: Option<&[u8]>) -> bool {
    match line {
        None => true,
        Some(b"\n") | Some(b"\r") | Some(b"\r\n") => true,
        Some(b"") => true,
        Some(_) => false,
    }
}

pub fn skip_rows(
    bytes: &[u8],
    remaining: usize,
    in_quote: bool,
    pending_cr: bool,
    line_delimiter: Option<&[u8]>,
) -> SkipResult {
    skip_rows_stream(
        bytes,
        remaining,
        in_quote,
        pending_cr,
        line_delimiter,
        false,
    )
}

pub fn skip_rows_stream(
    bytes: &[u8],
    mut remaining: usize,
    mut in_quote: bool,
    pending_cr: bool,
    line_delimiter: Option<&[u8]>,
    partial: bool,
) -> SkipResult {
    let len = bytes.len();
    let mut offset = if pending_cr && !bytes.is_empty() && bytes[0] == b'\n' {
        1
    } else {
        0
    };

    if remaining == 0 || offset >= len {
        return SkipResult {
            offset,
            remaining,
            in_quote,
            pending_cr: false,
        };
    }

    if !is_standard_line(line_delimiter) {
        let nl = line_delimiter.unwrap();
        let width = nl.len();
        while offset < len && remaining > 0 {
            if partial && !in_quote && len - offset < width {
                break;
            }
            if bytes[offset] == b'"' {
                in_quote = !in_quote;
                offset += 1;
            } else if !in_quote && bytes[offset..].starts_with(nl) {
                offset += width;
                remaining -= 1;
            } else {
                offset += 1;
            }
        }
        return SkipResult {
            offset,
            remaining,
            in_quote,
            pending_cr: false,
        };
    }

    let mut next_pending_cr = false;
    while offset < len && remaining > 0 {
        if in_quote {
            match memchr::memchr(b'"', &bytes[offset..]) {
                Some(rel) => {
                    offset += rel + 1;
                    in_quote = false;
                }
                None => {
                    offset = len;
                    break;
                }
            }
        } else {
            match memchr::memchr3(b'"', b'\n', b'\r', &bytes[offset..]) {
                Some(rel) => {
                    let hit = offset + rel;
                    let ch = bytes[hit];
                    if ch == b'"' {
                        in_quote = true;
                        offset = hit + 1;
                    } else {
                        remaining -= 1;
                        if ch == b'\r' {
                            if hit + 1 == len {
                                next_pending_cr = true;
                                offset = len;
                            } else if bytes[hit + 1] == b'\n' {
                                offset = hit + 2;
                            } else {
                                offset = hit + 1;
                            }
                        } else {
                            offset = hit + 1;
                        }
                    }
                }
                None => {
                    offset = len;
                    break;
                }
            }
        }
    }

    SkipResult {
        offset,
        remaining,
        in_quote,
        pending_cr: next_pending_cr,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_skip_multiline_quoted_preamble() {
        let csv = b"Report: Q4\r\n\"Line1\r\nLine2\"\r\nid,name\r\n1,alice\r\n";
        let res = skip_rows(csv, 2, false, false, None);
        assert_eq!(res.remaining, 0);
        assert_eq!(&csv[res.offset..], b"id,name\r\n1,alice\r\n");
    }
}
