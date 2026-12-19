export const CELL_DELIMITERS = [",", ";", "\t", "|", "^"] as const;
export const LINE_DELIMITERS = ["\r\n", "\r", "\n"] as const;

export const SAMPLE_BYTE_LIMIT = 8192;
const SAMPLE_LINE_LIMIT = 20;

function detectLine(length: number, codeAt: (index: number) => number, start: number, delimiter?: string): string {
  const limit = Math.min(length, start + SAMPLE_BYTE_LIMIT);
  let inQuotes = false;

  for (let i = start; i < limit; i++) {
    const ch = codeAt(i);
    if (ch === 34) {
      if (inQuotes) {
        if (codeAt(i + 1) === 34) {i++;}
        else {inQuotes = false;}
      } else if (i === start || (delimiter ? followsToken(i, codeAt, delimiter) : DELIM_MAP[codeAt(i - 1)])) {
        inQuotes = true;
      }
      continue;
    }
    if (inQuotes) {continue;}
    if (ch === 13) {
      return i + 1 < length && codeAt(i + 1) === 10 ? "\r\n" : "\r";
    }
    if (ch === 10) {return "\n";}
  }

  return "\r\n";
}

function followsToken(index: number, codeAt: (index: number) => number, token: string): boolean {
  for (let i = 0; i < token.length; i++) {
    if (codeAt(index - token.length + i) !== token.charCodeAt(i)) {return false;}
  }
  return true;
}

// Public detectors receive a file. Whole and streaming readers pass offset zero
// because their sample already starts after the file signature and skipped rows.
function byteStart(bytes: Uint8Array): number {
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
}

export function detectLineDelimiter(text: string, delimiter?: string, start = text.charCodeAt(0) === 0xfe_ff ? 1 : 0): string {
  return detectLine(text.length, i => text.charCodeAt(i), start, delimiter);
}

export function detectLineDelimiterBytes(bytes: Uint8Array, delimiter?: string, start = byteStart(bytes)): string {
  if (delimiter && /[\u0080-\uffff]/.test(delimiter)) {
    return detectLineDelimiter(sampleDecoder.decode(bytes.subarray(start, start + SAMPLE_BYTE_LIMIT)), delimiter, 0);
  }
  return detectLine(bytes.length, i => bytes[i]!, start, delimiter);
}

const DELIM_CODES = [44, 59, 9, 124, 94] as const; // , ; \t | ^

// 0 = not a candidate delimiter; 1..5 = slot index + 1 in CELL_DELIMITERS
const DELIM_MAP = /*#__PURE__*/ createDelimiterMap();

function createDelimiterMap(): Uint8Array {
  const slots = new Uint8Array(128);
  for (let i = 0; i < DELIM_CODES.length; i++) {slots[DELIM_CODES[i]!] = i + 1;}
  return slots;
}

const SCRATCH_TOTALS = /*#__PURE__*/ new Int32Array(5);
const SCRATCH_LINE_COUNTS = /*#__PURE__*/ new Int32Array(5);
const SCRATCH_FIRST_LINE_COUNTS = /*#__PURE__*/ new Int32Array(5);
const SCRATCH_CONSISTENT_LINES = /*#__PURE__*/ new Int32Array(5);

function pickBestDelimiter(
  totals: Int32Array,
  consistentLines: Int32Array,
  lineCount: number,
  excluded: string
): string {
  let bestIdx = -1;
  let bestScore = -1;

  for (let i = 0; i < DELIM_CODES.length; i++) {
    if (excluded.includes(CELL_DELIMITERS[i]!)) {continue;}
    if (bestIdx < 0) {bestIdx = i;}
    const total = totals[i]!;
    if (total === 0) {continue;}
    // Reward delimiters that appear consistently across lines over raw count
    const consistency = consistentLines[i]!;
    const score = lineCount > 1 ? consistency * 1_000_000 + total : total;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  return CELL_DELIMITERS[bestIdx] ?? ",";
}

function recordDelimiterLine(
  linesSeen: number,
  lineCounts: Int32Array,
  firstLineCounts: Int32Array,
  consistentLines: Int32Array
): void {
  if (linesSeen === 0) {
    for (let k = 0; k < 5; k++) {
      const c = lineCounts[k]!;
      firstLineCounts[k] = c;
      if (c > 0) {consistentLines[k] = 1;}
    }
  } else {
    for (let k = 0; k < 5; k++) {
      const c = lineCounts[k]!;
      if (c > 0 && c === firstLineCounts[k]) {
        consistentLines[k]!++;
      }
    }
  }
}

export function detectCellDelimiter(text: string, lineDelimiter: string, start = text.charCodeAt(0) === 0xfe_ff ? 1 : 0): string {
  while (text.charCodeAt(start) === 10 || text.charCodeAt(start) === 13) {start++;}
  const limit = Math.min(text.length, start + SAMPLE_BYTE_LIMIT);
  const custom = lineDelimiter && lineDelimiter !== "\n" && lineDelimiter !== "\r" && lineDelimiter !== "\r\n" ? lineDelimiter : "";
  const first = custom.charCodeAt(0);
  // A sample with no alternative candidate can only score comma or fall back to it.
  if (!custom.includes(",") && !/[;\t|^]/.test(text.slice(start, limit))) {return ",";}
  const totals = SCRATCH_TOTALS;
  const lineCounts = SCRATCH_LINE_COUNTS;
  const firstLineCounts = SCRATCH_FIRST_LINE_COUNTS;
  const consistentLines = SCRATCH_CONSISTENT_LINES;
  totals.fill(0);
  lineCounts.fill(0);
  firstLineCounts.fill(0);
  consistentLines.fill(0);

  let inQuotes = false;
  let lineHasContent = false;
  let linesSeen = 0;
  let lineStart = start;

  for (let i = start; i < limit; i++) {
    const ch = text.charCodeAt(i);
    if (!inQuotes && (custom ? ch === first && text.startsWith(custom, i) : ch === 13 || ch === 10)) {
      if (custom) {i += custom.length - 1;}
      else if (ch === 13 && i + 1 < limit && text.charCodeAt(i + 1) === 10) {i++;}
      lineStart = i + 1;
      if (lineHasContent) {
        recordDelimiterLine(linesSeen, lineCounts, firstLineCounts, consistentLines);
        lineCounts.fill(0);
        lineHasContent = false;
        if (++linesSeen >= SAMPLE_LINE_LIMIT) {break;}
      }
      continue;
    }
    lineHasContent = true;
    if (ch === 34) {
      if (inQuotes && i + 1 < limit && text.charCodeAt(i + 1) === 34) {
        i++;
      } else if (inQuotes || i === lineStart || DELIM_MAP[text.charCodeAt(i - 1)]) {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (inQuotes || ch >= 128) {continue;}

    const slot = DELIM_MAP[ch]!;
    if (slot !== 0) {
      const idx = slot - 1;
      totals[idx]!++;
      lineCounts[idx]!++;
    }
  }

  // Account for last partial line if no trailing newline
  if (linesSeen < SAMPLE_LINE_LIMIT) {
    for (let k = 0; k < 5; k++) {
      if (lineCounts[k]! > 0) {
        recordDelimiterLine(linesSeen, lineCounts, firstLineCounts, consistentLines);
        linesSeen++;
        break;
      }
    }
  }

  return pickBestDelimiter(totals, consistentLines, linesSeen, custom);
}

// Decode only the bounded sample so custom record separators can be non-ASCII.
const sampleDecoder = /*#__PURE__*/ new TextDecoder("utf-8", { ignoreBOM: true });

export function detectCellDelimiterBytes(bytes: Uint8Array, lineDelimiter: string, start = byteStart(bytes)): string {
  while (bytes[start] === 10 || bytes[start] === 13) {start++;}
  return detectCellDelimiter(sampleDecoder.decode(bytes.subarray(start, start + SAMPLE_BYTE_LIMIT)), lineDelimiter, 0);
}
