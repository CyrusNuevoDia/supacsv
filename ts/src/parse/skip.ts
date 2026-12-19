export interface SkipState {
  offset: number;
  remaining: number;
  inQuote: boolean;
  pendingCR: boolean;
  fieldStart: boolean;
}

export function isSkipDelimiter(code: number, delimiterCode: number): boolean {
  return delimiterCode === -1
    ? code === 44 || code === 59 || code === 9 || code === 124 || code === 94
    : code === delimiterCode;
}

function isCustomLine(line: string | undefined): line is string {
  return !!line && line !== "\n" && line !== "\r" && line !== "\r\n";
}

// Multi-unit tokens can straddle a push. Leave an ambiguous suffix unconsumed.
function skipCustom(
  length: number, offset: number, remaining: number, inQuote: boolean, fieldStart: boolean,
  codeAt: (offset: number) => number, cell: string | Uint8Array | undefined, line: string | Uint8Array | undefined
): SkipState {
  function matches(token: string | Uint8Array): boolean {
    for (let i = 0; i < token.length && offset + i < length; i++) {
      if (codeAt(offset + i) !== (typeof token === "string" ? token.charCodeAt(i) : token[i])) {return false;}
    }
    return true;
  }

  let pendingCR = false;
  while (offset < length && remaining > 0) {
    const ch = codeAt(offset);
    if (ch === 34 && (inQuote || fieldStart)) {
      inQuote = !inQuote;
      // A second adjacent quote reopens the same quoted field, even across pushes.
      fieldStart = !inQuote;
      offset++;
    } else if (inQuote) {
      offset++;
    } else if (cell && matches(cell)) {
      if (offset + cell.length > length) {break;}
      offset += cell.length;
      fieldStart = true;
    } else if (line ? matches(line) : ch === 10 || ch === 13) {
      if (line) {
        if (offset + line.length > length) {break;}
        offset += line.length;
      } else {
        offset++;
        pendingCR = ch === 13 && offset === length;
        if (ch === 13 && codeAt(offset) === 10) {offset++;}
      }
      remaining--;
      fieldStart = true;
    } else {
      fieldStart = !cell && isSkipDelimiter(ch, -1);
      offset++;
    }
  }
  return { offset, remaining, inQuote, pendingCR, fieldStart };
}

// Cache each native indexOf result. A long quoted field can jump over many
// newlines, while an input with no quotes needs only one quote search.
function skipStandard(
  length: number, offset: number, remaining: number, inQuote: boolean, fieldStart: boolean,
  afterDelimiter: (index: number) => boolean,
  nextQuote: (start: number) => number, nextLF: (start: number) => number, nextCR: (start: number) => number
): SkipState {
  let quote = -1, lf = -1, cr = -1;
  let pendingCR = false;
  while (offset < length && remaining > 0) {
    if (quote < offset) {
      quote = nextQuote(offset);
      if (quote < 0) {quote = length;}
    }
    if (inQuote) {
      if (quote === length) { offset = length; break; }
      offset = quote + 1;
      inQuote = false;
      fieldStart = true;
      continue;
    }
    if (lf < offset) {
      lf = nextLF(offset);
      if (lf < 0) {lf = length;}
    }
    if (cr < offset) {
      cr = nextCR(offset);
      if (cr < 0) {cr = length;}
    }
    const start = offset;
    offset = Math.min(quote, lf, cr);
    if (offset === length) {
      fieldStart = afterDelimiter(offset);
      break;
    }
    if (offset === quote) {
      inQuote = offset === start ? fieldStart : afterDelimiter(offset);
      fieldStart = false;
    } else {
      fieldStart = true;
      remaining--;
      if (offset === cr) {
        if (offset + 1 === length) {pendingCR = true;}
        else if (lf === offset + 1) {offset++;}
      }
    }
    offset++;
  }
  return { offset, remaining, inQuote, pendingCR, fieldStart };
}

export function skipRowsString(
  text: string, remaining: number, inQuote = false, pendingCR = false, lineDelimiter?: string,
  cellDelimiter?: string, fieldStart = true
): SkipState {
  const start = pendingCR && text.charCodeAt(0) === 10 ? 1 : 0;
  const line = isCustomLine(lineDelimiter) ? lineDelimiter : undefined;
  if (line || (cellDelimiter && cellDelimiter.length > 1)) {
    return skipCustom(text.length, start, remaining, inQuote, fieldStart, i => text.charCodeAt(i), cellDelimiter, line);
  }
  const code = cellDelimiter ? cellDelimiter.charCodeAt(0) : -1;
  return skipStandard(text.length, start, remaining, inQuote, fieldStart,
    i => isSkipDelimiter(text.charCodeAt(i - 1), code),
    i => text.indexOf('"', i), i => text.indexOf("\n", i), i => text.indexOf("\r", i));
}

export function skipRowsBytes(
  bytes: Uint8Array, remaining: number, inQuote = false, pendingCR = false, lineDelimiter?: string,
  cellDelimiter?: string, fieldStart = true
): SkipState {
  const start = pendingCR && bytes[0] === 10 ? 1 : 0;
  const code = cellDelimiter ? cellDelimiter.charCodeAt(0) : -1;
  const line = isCustomLine(lineDelimiter) ? lineDelimiter : undefined;
  if (line || code >= 128 || (cellDelimiter && cellDelimiter.length > 1)) {
    const encoder = new TextEncoder();
    return skipCustom(bytes.length, start, remaining, inQuote, fieldStart, i => bytes[i]!,
      cellDelimiter ? encoder.encode(cellDelimiter) : undefined, line ? encoder.encode(line) : undefined);
  }
  return skipStandard(bytes.length, start, remaining, inQuote, fieldStart,
    i => isSkipDelimiter(bytes[i - 1]!, code),
    i => bytes.indexOf(34, i), i => bytes.indexOf(10, i), i => bytes.indexOf(13, i));
}
