import { compileParseCasts } from "./cast";
import {
  detectCellDelimiter,
  detectCellDelimiterBytes,
  detectLineDelimiter,
  detectLineDelimiterBytes,
} from "./detect";
import { createWASMStreamParser, parseBytes, skipRowsBytes, skipRowsString } from './bytes';
import type { WASMStreamParser } from './bytes';
import { createStringStreamState, parseStringChunk } from "./string";
import type {
  CSVDeserializeMap,
  CSVOptions,
  CSVStreamInput,
  ResolvedParseOptions,
} from "../types";
import { getWASMSIMDScanner } from "./wasm-simd";

const LIMIT_REACHED = /*#__PURE__*/ new Error("limit");
const DETECT_SAMPLE_LIMIT = 4096;
const SLICE_CHUNK_SIZE = 262_144;
const FIRST_ROW_BATCH_SIZE = 16 * 1024;
const ROW_BATCH_SIZE = 64 * 1024;
const EMPTY_BYTES = /*#__PURE__*/ new Uint8Array(0);
const UTF8_STREAM_DECODER = /*#__PURE__*/ new TextDecoder("utf-8", { ignoreBOM: true });

function utf8SafeCut(buf: Uint8Array, len: number): number {
  if (len === 0 || buf[len - 1]! < 0x80) {return len;}
  const minPos = len > 3 ? len - 3 : 0;
  let i = len - 1;
  while (i > minPos && (buf[i]! & 0xc0) === 0x80) {i--;}
  const lead = buf[i]!;
  let need: number;
  if (lead >= 0xf0 && lead <= 0xf4) {need = 4;}
  else if (lead >= 0xe0 && lead <= 0xef) {need = 3;}
  else if (lead >= 0xc2 && lead <= 0xdf) {need = 2;}
  else {return len;}
  return i + need <= len ? len : i;
}

class FastUTF8StreamDecoder {
  private readonly carry = new Uint8Array(4);
  private carryLen = 0;

  decode(chunk: Uint8Array): string {
    if (chunk.length === 0) {return "";}
    let prefix = "";
    if (this.carryLen > 0) {
      const lead = this.carry[0]!;
      const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
      let take = 0;
      while (
        take < chunk.length &&
        this.carryLen + take < need &&
        (chunk[take]! & 0xc0) === 0x80
      ) {
        this.carry[this.carryLen + take] = chunk[take]!;
        take++;
      }
      this.carryLen += take;
      chunk = chunk.subarray(take);
      if (this.carryLen < need && chunk.length === 0) {
        return "";
      }
      prefix = UTF8_STREAM_DECODER.decode(this.carry.subarray(0, this.carryLen));
      this.carryLen = 0;
    }
    const cut = utf8SafeCut(chunk, chunk.length);
    let body = "";
    if (cut > 0) {
      body = UTF8_STREAM_DECODER.decode(cut === chunk.length ? chunk : chunk.subarray(0, cut));
    }
    if (cut < chunk.length) {
      this.carryLen = chunk.length - cut;
      for (let j = 0; j < this.carryLen; j++) {
        this.carry[j] = chunk[cut + j]!;
      }
    }
    return prefix.length === 0 ? body : prefix + body;
  }

  finish(): string {
    if (this.carryLen === 0) {return "";}
    const tail = UTF8_STREAM_DECODER.decode(this.carry.subarray(0, this.carryLen));
    this.carryLen = 0;
    return tail;
  }
}

function hasDenseUTF8Sample(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, 16_384);
  let start = 0;
  const headerLimit = Math.min(end, 4096);
  for (let i = 0; i < headerLimit; i++) {
    if (bytes[i] === 10) {
      start = i + 1;
      break;
    }
  }
  const span = end - start;
  if (span < 256) {return false;}
  const stride = span >>> 6;
  let nonAscii = 0;
  for (let i = start + (stride >>> 1), count = 0; count < 64; i += stride, count++) {
    if (bytes[i]! >= 128) {nonAscii++;}
  }
  return nonAscii >= 24;
}

// A nearby physical LF avoids joining most pieces to a partial row. The
// splitter still validates quoted and multiline fields at either boundary.
function stringBatchEnd(text: string, start: number, size: number): number {
  const end = start + size;
  if (end >= text.length) {return text.length;}
  const tail = text.slice(end - 1024, end);
  const lf = tail.lastIndexOf("\n");
  return lf === -1 ? end : end - tail.length + lf + 1;
}

function* stringSlices(text: string, size: number, align: boolean): IterableIterator<string> {
  for (let start = 0; start < text.length;) {
    const end = align ? stringBatchEnd(text, start, size) : Math.min(start + size, text.length);
    yield text.slice(start, end);
    start = end;
  }
}

function stripLeadingBOMBytes(bytes: Uint8Array): Uint8Array {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return bytes.subarray(3);
  }
  return bytes;
}

function hasNonBlankByte(bytes: Uint8Array): boolean {
  for (let i = 0, len = bytes.length; i < len; i++) {
    if (bytes[i]! > 32) {return true;}
  }
  return false;
}

function hasNonBlankChar(text: string): boolean {
  for (let i = 0, len = text.length; i < len; i++) {
    if (text.charCodeAt(i) > 32) {return true;}
  }
  return false;
}

function resolveOptionsFromBytes(
  sample: Uint8Array,
  options: CSVOptions
): ResolvedParseOptions {
  const header = options.header ?? true;
  const cast = options.cast ?? true;
  const lineDelimiter = options.newline || detectLineDelimiterBytes(sample);
  const cellDelimiter = options.delimiter || detectCellDelimiterBytes(sample, lineDelimiter);
  return { header, cast, lineDelimiter, cellDelimiter, columns: options.columns };
}

function resolveOptionsFromString(
  sample: string,
  options: CSVOptions
): ResolvedParseOptions {
  const header = options.header ?? true;
  const cast = options.cast ?? true;
  const lineDelimiter = options.newline || detectLineDelimiter(sample);
  const cellDelimiter = options.delimiter || detectCellDelimiter(sample, lineDelimiter);
  return { header, cast, lineDelimiter, cellDelimiter, columns: options.columns };
}

// Return the position after the last physical line break in [start, end).
function lastLineBreak(text: string, start: number, end: number): number {
  for (let i = end; i > start; i--) {
    const ch = text.charCodeAt(i - 1);
    if (ch === 10 || ch === 13) {return i;}
  }
  return 0;
}

class StringStreamSplitter {
  private carry = "";
  private readonly fragments: Array<string> = [];
  private scanIdx = 0;
  private inQuote = false;
  private atCellStart = true;
  private seenContent = false;
  private readonly state;
  private readonly delim: string;
  private readonly delimLen: number;
  private readonly delim0: number;
  private readonly nl: string;
  private readonly nlLen: number;
  private readonly nl0: number;
  private readonly standardNewline: boolean;

  constructor(
    private readonly opts: ResolvedParseOptions,
    private readonly deserialize: CSVDeserializeMap,
    callback: (row: unknown, index: number) => void,
    private readonly stripCellBOM = false
  ) {
    this.state = createStringStreamState(opts, callback);
    this.delim = opts.cellDelimiter;
    this.delimLen = this.delim.length;
    this.delim0 = this.delim.charCodeAt(0);
    this.nl = opts.lineDelimiter;
    this.nlLen = this.nl.length;
    this.nl0 = this.nl.charCodeAt(0);
    this.standardNewline =
      this.nl === "\r\n" || this.nl === "\n" || this.nl === "\r";
  }

  push(chunk: string): void {
    if (chunk.length === 0) {return;}

    const text = this.carry.length === 0 ? chunk : this.carry + chunk;
    if (!this.seenContent) {
      if (!hasNonBlankChar(chunk)) {
        this.carry = text;
        return;
      }
      this.seenContent = true;
    }

    const len = text.length;
    const { standardNewline, delimLen, delim0, nlLen, nl0, delim, nl } = this;

    let i = this.scanIdx;
    let inQuote = this.inQuote;
    let atCellStart = this.atCellStart;
    let lastSafeSplit = 0;

    if (standardNewline && delimLen === 1) {
      // If the last quote before a line break follows ordinary field text, it
      // can only close a quoted field or be literal. Either way the break is safe.
      const scanEnd = text.charCodeAt(len - 1) === 13 ? len - 1 : len;
      let end = lastLineBreak(text, i, scanEnd);
      while (end > i) {
        const quote = text.lastIndexOf('"', end - 1);
        const prev = text.charCodeAt(quote - 1);
        if (
          (quote < i && !inQuote) ||
          (quote > i && prev !== delim0 && prev !== 34 && prev !== 13 && prev !== 10)
        ) {
          lastSafeSplit = end;
          i = end;
          inQuote = false;
          atCellStart = true;
          break;
        }
        end = lastLineBreak(text, i, quote);
      }
      while (i < len) {
        if (inQuote) {
          const nextQ = text.indexOf('"', i);
          if (nextQ === -1) {
            i = len;
            break;
          }
          if (nextQ + 1 === len) {
            // Wait for next character to distinguish escaped "" from closing "
            i = nextQ;
            break;
          }
          if (text.charCodeAt(nextQ + 1) === 34) {
            i = nextQ + 2;
            continue;
          }
          inQuote = false;
          atCellStart = false;
          i = nextQ + 1;
          continue;
        }

        const nextQ = text.indexOf('"', i);
        const segEnd = nextQ === -1 ? len : nextQ;
        const searchEnd =
          segEnd === len && len > 0 && text.charCodeAt(len - 1) === 13
            ? len - 1
            : segEnd;

        lastSafeSplit = lastLineBreak(text, i, searchEnd) || lastSafeSplit;

        if (nextQ === -1) {
          if (searchEnd > i) {
            const prevCh = text.charCodeAt(searchEnd - 1);
            atCellStart = prevCh === delim0 || prevCh === 10 || prevCh === 13;
          }
          i = searchEnd;
          break;
        }

        let quoteAtStart: boolean;
        if (nextQ === i) {
          quoteAtStart = atCellStart;
        } else {
          const prevCh = text.charCodeAt(nextQ - 1);
          quoteAtStart = prevCh === delim0 || prevCh === 10 || prevCh === 13;
        }
        if (quoteAtStart) {
          inQuote = true;
        }
        atCellStart = false;
        i = nextQ + 1;
      }
    } else {
      while (i < len) {
        if (inQuote) {
          const nextQ = text.indexOf('"', i);
          if (nextQ === -1) {
            i = len;
            break;
          }
          if (nextQ + 1 === len) {
            // Wait for next character to distinguish escaped "" from closing "
            i = nextQ;
            break;
          }
          if (text.charCodeAt(nextQ + 1) === 34) {
            i = nextQ + 2;
            continue;
          }
          inQuote = false;
          atCellStart = false;
          i = nextQ + 1;
          continue;
        }

        const ch = text.charCodeAt(i);
        if (ch === 34) {
          if (atCellStart) {
            inQuote = true;
            atCellStart = false;
          }
          i++;
          continue;
        }

        if (standardNewline) {
          if (ch === 10) {
            i++;
            lastSafeSplit = i;
            atCellStart = true;
            continue;
          }
          if (ch === 13) {
            if (i + 1 === len) {
              break;
            }
            i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
            lastSafeSplit = i;
            atCellStart = true;
            continue;
          }
        } else if (ch === nl0) {
          if (len - i < nlLen) {break;}
          if (text.startsWith(nl, i)) {
            i += nlLen;
            lastSafeSplit = i;
            atCellStart = true;
            continue;
          }
        }

        if (delimLen === 1) {
          if (ch === delim0) {
            atCellStart = true;
            i++;
            continue;
          }
        } else if (ch === delim0) {
          if (len - i < delimLen) {break;}
          if (text.startsWith(delim, i)) {
            atCellStart = true;
            i += delimLen;
            continue;
          }
        }

        atCellStart = false;
        i++;
      }
    }

    if (lastSafeSplit > 0) {
      this.parseComplete(text.slice(0, lastSafeSplit));
      this.carry = text.slice(lastSafeSplit);
      this.scanIdx = Math.max(0, i - lastSafeSplit);
    } else if (i >= 16_384) {
      // A long record can span many pushes. Keep scanned pieces separately so
      // searching the next piece doesn't flatten the entire unfinished record.
      this.fragments.push(text.slice(0, i));
      this.carry = text.slice(i);
      this.scanIdx = 0;
    } else {
      this.carry = text;
      this.scanIdx = i;
    }
    this.inQuote = inQuote;
    this.atCellStart = atCellStart;
  }

  private parseComplete(text: string): void {
    if (this.fragments.length > 0) {
      this.fragments.push(text);
      text = this.fragments.join("");
      this.fragments.length = 0;
    }
    if (this.stripCellBOM && text.includes("\uFEFF")) {
      this.state.stripCellBOM = true;
      try {
        parseStringChunk(text, this.opts, this.deserialize, this.state);
      } finally {
        this.state.stripCellBOM = false;
      }
    } else {
      parseStringChunk(text, this.opts, this.deserialize, this.state);
    }
  }

  finish(): void {
    if (this.seenContent && (this.carry.length > 0 || this.fragments.length > 0)) {
      this.parseComplete(this.carry);
    }
    this.carry = "";
  }
}

/**
 * Unified push state machine shared identically by sync and async stream runners.
 */
class ChunkStreamMachine {
  private mode: "unset" | "bytes-init" | "bytes-wasm" | "bytes-decode" | "string-init" | "string" = "unset";
  private readonly needDetect: boolean;
  private byteInitBuffer = EMPTY_BYTES;
  private byteInitLen = 0;
  private bomStripped = false;
  private seenNonBlank = false;
  private wasmParser: WASMStreamParser | null = null;
  private textDecoder: FastUTF8StreamDecoder | null = null;
  private stringSample = "";
  private stringSplitter: StringStreamSplitter | null = null;
  private finished = false;
  private skipRemaining: number;
  private skipInQuote = false;
  private skipPendingCR = false;
  private skipByteTail: Uint8Array = EMPTY_BYTES;
  private skipStringTail = "";
  private readonly skipLineDelim: string | undefined;
  private readonly emitRow: (row: unknown, index: number) => void;
  public limitReached = false;
  remainder: Uint8Array | string | undefined;

  constructor(
    private readonly options: CSVOptions,
    private readonly deserialize: CSVDeserializeMap,
    onRow: (row: unknown, index: number) => void,
    private maxBatchSize = Infinity
  ) {
    this.needDetect = !options.newline || !options.delimiter;
    this.skipRemaining =
      options.skip !== undefined && options.skip > 0 ? Math.floor(options.skip) : 0;
    this.skipLineDelim = options.newline;
    const limit =
      options.limit !== undefined ? Math.max(0, Math.floor(options.limit)) : undefined;
    this.limitReached = limit === 0;
    if (limit !== undefined) {
      let emitted = 0;
      this.emitRow = (row, index) => {
        onRow(row, index);
        if (++emitted >= limit) {
          this.limitReached = true;
          throw LIMIT_REACHED;
        }
      };
    } else {
      this.emitRow = onRow;
    }
  }

  consume(next: IteratorResult<Uint8Array | string>): boolean {
    const completed = !!next.done;
    this.remainder = undefined;
    try {
      if (completed) {this.finish();}
      else {this.consumeChunk(next.value);}
    } catch (error) {
      // Stop inside the current chunk, including rows flushed at EOF.
      if (error !== LIMIT_REACHED) {throw error;}
    }
    return completed;
  }

  private consumeChunk(chunk: Uint8Array | string): void {
    // A tiny detection prefix followed by a large chunk only needs a bounded
    // join. Keep the original tail available for the next iterator request.
    const buffered = typeof chunk === "string" ? this.stringSample.length : this.byteInitLen;
    if (buffered > 0 && buffered < DETECT_SAMPLE_LIMIT && this.skipRemaining === 0 && !this.skipPendingCR &&
        (typeof chunk === "string" || chunk instanceof Uint8Array) && chunk.length > ROW_BATCH_SIZE) {
      const size = Math.min(ROW_BATCH_SIZE / 2, this.maxBatchSize) - buffered;
      const head = typeof chunk === "string" ? chunk.slice(0, size) : chunk.subarray(0, size);
      // A split UTF-8 BOM alone cannot start the parser.
      if (typeof head === "string" ? hasNonBlankChar(head) : hasNonBlankByte(head.subarray(3))) {
        this.push(head);
        const tail = typeof chunk === "string" ? chunk.slice(size) : chunk.subarray(size);
        if (this.maxBatchSize === Infinity) {this.push(tail);}
        else {this.remainder = tail;}
        return;
      }
    }
    this.push(chunk);
  }

  private nextBatchSize(): number {
    const size = Math.min(this.maxBatchSize, SLICE_CHUNK_SIZE);
    // Give consumers the first rows promptly, then amortize subsequent reads.
    if (this.maxBatchSize < ROW_BATCH_SIZE) {this.maxBatchSize = ROW_BATCH_SIZE;}
    return size;
  }

  private push(chunk: unknown): void {
    if (chunk instanceof Uint8Array) {
      if (chunk.length === 0) {return;}
      if (this.mode === "unset") {
        this.mode = "bytes-init";
      } else if (this.mode === "string-init" || this.mode === "string") {
        throw new Error("Incompatible format!");
      }
      this.pushBytes(chunk);
      return;
    }

    if (typeof chunk === "string") {
      if (chunk.length === 0) {return;}
      if (this.mode === "unset") {
        this.mode = "string-init";
      } else if (
        this.mode === "bytes-init" ||
        this.mode === "bytes-wasm" ||
        this.mode === "bytes-decode"
      ) {
        throw new Error("Incompatible format!");
      }
      this.pushString(chunk);
      return;
    }

    throw new Error("Incompatible format!");
  }

  private parseByteChunk(chunk: Uint8Array): void {
    const size = this.nextBatchSize();
    for (let start = 0; start < chunk.length; start += size) {
      const end = start + size;
      const part = chunk.length <= size ? chunk : chunk.subarray(start, end);
      if (this.wasmParser !== null) {
        this.wasmParser.push(part);
      } else {
        const text = this.textDecoder!.decode(part);
        if (text.length > 0) {this.stringSplitter!.push(text);}
      }
      if (this.maxBatchSize !== Infinity && end < chunk.length) {
        this.remainder = chunk.subarray(end);
        return;
      }
    }
  }

  private bufferBytes(chunk: Uint8Array): void {
    const length = this.byteInitLen + chunk.length;
    if (length > this.byteInitBuffer.length) {
      const buffer = new Uint8Array(Math.max(length, this.byteInitBuffer.length * 2));
      buffer.set(this.byteInitBuffer.subarray(0, this.byteInitLen));
      this.byteInitBuffer = buffer;
    }
    // Producers may reuse their chunk as soon as we request the next one.
    this.byteInitBuffer.set(chunk, this.byteInitLen);
    this.byteInitLen = length;
  }

  private takeBytes(chunk: Uint8Array): Uint8Array {
    if (this.byteInitLen === 0) {return chunk;}
    this.bufferBytes(chunk);
    const bytes = this.byteInitBuffer.subarray(0, this.byteInitLen);
    this.byteInitBuffer = EMPTY_BYTES;
    this.byteInitLen = 0;
    return bytes;
  }

  private advanceByteSkip(skipBuf: Uint8Array, partial: boolean): Uint8Array | null {
    if (this.skipByteTail.length > 0) {
      const joined = new Uint8Array(this.skipByteTail.length + skipBuf.length);
      joined.set(this.skipByteTail, 0);
      joined.set(skipBuf, this.skipByteTail.length);
      skipBuf = joined;
      this.skipByteTail = EMPTY_BYTES;
    }
    const res = skipRowsBytes(
      skipBuf,
      this.skipRemaining,
      this.skipInQuote,
      this.skipPendingCR,
      this.skipLineDelim
    );
    this.skipRemaining = res.remaining;
    this.skipInQuote = res.inQuote;
    this.skipPendingCR = res.pendingCR;
    if (partial && res.remaining > 0 && res.offset < skipBuf.length) {
      this.skipByteTail = skipBuf.slice(res.offset);
      return null;
    }
    if (res.remaining > 0 || res.offset >= skipBuf.length) {return null;}
    return skipBuf.subarray(res.offset);
  }

  private pushBytes(chunk: Uint8Array): void {
    if (this.mode !== "bytes-init") {
      this.parseByteChunk(chunk);
      return;
    }

    // bytes-init
    if (this.skipRemaining > 0 || this.skipPendingCR) {
      let skipBuf = chunk;
      if (!this.bomStripped) {
        // Buffer up to 3 bytes if BOM could be split across tiny chunks
        if (this.byteInitLen + chunk.length < 3) {
          this.bufferBytes(chunk);
          return;
        }
        skipBuf = stripLeadingBOMBytes(this.takeBytes(chunk));
        this.bomStripped = true;
      }
      const rest = this.advanceByteSkip(skipBuf, true);
      if (rest === null) {return;}
      chunk = rest;
    }

    const minBootstrap = this.needDetect ? DETECT_SAMPLE_LIMIT : 3;
    // Once the bootstrap threshold has been reached, only an entirely blank
    // prefix can still be waiting here. Check each new chunk once.
    const blankPrefix = this.byteInitLen >= minBootstrap;
    if (
      this.byteInitLen + chunk.length < minBootstrap ||
      (blankPrefix && !hasNonBlankByte(chunk))
    ) {
      this.bufferBytes(chunk);
      return;
    }

    let buf = this.takeBytes(chunk);
    if (!this.bomStripped) {
      buf = stripLeadingBOMBytes(buf);
      this.bomStripped = true;
    }
    if (!blankPrefix && !hasNonBlankByte(buf)) {
      this.bufferBytes(buf);
      return;
    }

    this.seenNonBlank = true;
    this.startBytesPipeline(buf, false);
  }

  private startBytesPipeline(bootstrap: Uint8Array, isEOF: boolean): void {
    const resolvedOpts = resolveOptionsFromBytes(bootstrap, this.options);
    if (isEOF) {
      parseBytes(bootstrap, resolvedOpts, this.deserialize, this.emitRow);
      this.finished = true;
      return;
    }

    const standardNewline =
      resolvedOpts.lineDelimiter === "\r\n" ||
      resolvedOpts.lineDelimiter === "\n" ||
      resolvedOpts.lineDelimiter === "\r";
    const delim = resolvedOpts.cellDelimiter;
    const standardBytePath =
      standardNewline && delim.length === 1 && delim.charCodeAt(0) < 128;
    const denseUTF8 =
      standardBytePath &&
      !Array.isArray(resolvedOpts.cast) &&
      hasDenseUTF8Sample(bootstrap);
    const scanner = standardBytePath && !denseUTF8 ? getWASMSIMDScanner() : null;

    if (scanner !== null) {
      const hasHeader =
        resolvedOpts.header === true || Array.isArray(resolvedOpts.header);
      const initialHeaders = Array.isArray(resolvedOpts.header)
        ? resolvedOpts.header
        : null;
      const compiledCasts = compileParseCasts(resolvedOpts.cast, this.deserialize);
      const castBool = resolvedOpts.cast !== false && compiledCasts === null;
      this.wasmParser = createWASMStreamParser(
        scanner,
        delim.charCodeAt(0),
        hasHeader,
        initialHeaders,
        castBool,
        compiledCasts,
        this.emitRow,
        hasHeader && resolvedOpts.columns !== undefined ? resolvedOpts.columns : null
      );
      this.mode = "bytes-wasm";
    } else {
      this.textDecoder = new FastUTF8StreamDecoder();
      this.stringSplitter = new StringStreamSplitter(
        resolvedOpts,
        this.deserialize,
        this.emitRow,
        denseUTF8
      );
      this.mode = "bytes-decode";
    }
    this.parseByteChunk(bootstrap);
  }

  private parseStringChunk(chunk: string): void {
    const size = this.nextBatchSize();
    for (let start = 0; start < chunk.length;) {
      const end = stringBatchEnd(chunk, start, size);
      this.stringSplitter!.push(chunk.length <= size ? chunk : chunk.slice(start, end));
      if (this.maxBatchSize !== Infinity && end < chunk.length) {
        this.remainder = chunk.slice(end);
        return;
      }
      start = end;
    }
  }

  private pushString(chunk: string): void {
    if (this.mode === "string") {
      this.parseStringChunk(chunk);
      return;
    }

    // string-init
    if (!this.bomStripped) {
      this.bomStripped = true;
      if (chunk.charCodeAt(0) === 0xfe_ff) {
        chunk = chunk.slice(1);
        if (chunk.length === 0) {return;}
      }
    }
    if (this.skipRemaining > 0 || this.skipPendingCR) {
      const skipText = this.skipStringTail.length > 0 ? this.skipStringTail + chunk : chunk;
      this.skipStringTail = "";
      const res = skipRowsString(
        skipText,
        this.skipRemaining,
        this.skipInQuote,
        this.skipPendingCR,
        this.skipLineDelim
      );
      this.skipRemaining = res.remaining;
      this.skipInQuote = res.inQuote;
      this.skipPendingCR = res.pendingCR;
      if (res.remaining > 0 && res.offset < skipText.length) {
        this.skipStringTail = skipText.slice(res.offset);
        return;
      }
      if (res.offset >= skipText.length) {return;}
      chunk = skipText.slice(res.offset);
    }
    this.stringSample += chunk;
    if (!this.seenNonBlank && hasNonBlankChar(chunk)) {
      this.seenNonBlank = true;
    }

    const minChars = this.needDetect ? DETECT_SAMPLE_LIMIT : 1;
    if (!this.seenNonBlank || this.stringSample.length < minChars) {
      return;
    }

    this.startStringPipeline(this.stringSample);
    this.stringSample = "";
  }

  private startStringPipeline(bootstrap: string): void {
    const resolvedOpts = resolveOptionsFromString(bootstrap, this.options);
    this.stringSplitter = new StringStreamSplitter(
      resolvedOpts,
      this.deserialize,
      this.emitRow
    );
    this.mode = "string";
    this.parseStringChunk(bootstrap);
  }

  private finish(): void {
    if (this.finished || this.limitReached) {return;}
    this.finished = true;

    if (this.mode === "unset") {return;}

    if (
      this.mode === "bytes-init" &&
      this.byteInitLen > 0 &&
      (this.skipRemaining > 0 || this.skipPendingCR)
    ) {
      let skipBuf = this.takeBytes(EMPTY_BYTES);
      if (!this.bomStripped) {
        skipBuf = stripLeadingBOMBytes(skipBuf);
        this.bomStripped = true;
      }
      const rest = this.advanceByteSkip(skipBuf, false);
      if (rest === null || !hasNonBlankByte(rest)) {return;}
      this.startBytesPipeline(rest, true);
      return;
    }

    if (this.skipRemaining > 0) {return;}

    if (this.mode === "bytes-init") {
      const minBootstrap = this.needDetect ? DETECT_SAMPLE_LIMIT : 3;
      if (this.byteInitLen === 0 || this.byteInitLen >= minBootstrap) {return;}
      let buf = this.takeBytes(EMPTY_BYTES);
      if (!this.bomStripped) {
        buf = stripLeadingBOMBytes(buf);
        this.bomStripped = true;
      }
      if (!hasNonBlankByte(buf)) {return;}
      this.startBytesPipeline(buf, true);
      return;
    }

    if (this.mode === "bytes-wasm") {
      this.wasmParser!.finish();
      this.wasmParser = null;
      return;
    }

    if (this.mode === "bytes-decode") {
      const tail = this.textDecoder!.finish();
      if (tail.length > 0) {this.stringSplitter!.push(tail);}
      this.stringSplitter!.finish();
      this.stringSplitter = null;
      this.textDecoder = null;
      return;
    }

    if (this.mode === "string-init") {
      if (!this.seenNonBlank || this.stringSample.length === 0) {return;}
      const sample = this.stringSample;
      this.stringSample = "";
      const opts = resolveOptionsFromString(sample, this.options);
      parseStringChunk(sample, opts, this.deserialize, createStringStreamState(opts, this.emitRow));
      return;
    }

    if (this.mode === "string") {
      this.stringSplitter!.finish();
      this.stringSplitter = null;
    }
  }
}

interface NodeReadableLike {
  on(event: string, listener: (...args: Array<unknown>) => void): unknown;
  once(event: string, listener: (...args: Array<unknown>) => void): unknown;
  removeListener(event: string, listener: (...args: Array<unknown>) => void): unknown;
  pause(): unknown;
  destroy(): unknown;
  readableEnded?: boolean;
  destroyed?: boolean;
}

function isNodeReadable(source: CSVStreamInput): source is NodeReadableLike & CSVStreamInput {
  if (source === null || typeof source !== "object") {return false;}
  const s = source as Partial<NodeReadableLike> & { getReader?: unknown };
  return (
    typeof s.on === "function" &&
    typeof s.once === "function" &&
    typeof s.removeListener === "function" &&
    typeof s.pause === "function" &&
    typeof s.destroy === "function" &&
    typeof s.getReader !== "function"
  );
}

type ClassifiedSource =
  | { isAsync: false; iter: Iterator<Uint8Array | string> }
  | { isAsync: true; iter: AsyncIterator<Uint8Array | string>; stream?: undefined; nodeReadable?: undefined }
  | { isAsync: true; iter?: undefined; stream: ReadableStream<Uint8Array | string>; nodeReadable?: undefined }
  | { isAsync: true; iter?: undefined; stream?: undefined; nodeReadable: NodeReadableLike };

function classifySource(source: CSVStreamInput, callback: boolean, options: CSVOptions): ClassifiedSource {
  if (typeof source === "string" && source.length > ROW_BATCH_SIZE) {
    const align = !(options.skip && options.skip > 0);
    const size = callback || !align ? SLICE_CHUNK_SIZE : ROW_BATCH_SIZE;
    return { isAsync: false, iter: stringSlices(source, size, align) };
  }
  if (typeof source === "string" || source instanceof Uint8Array) {
    return { isAsync: false, iter: [source].values() };
  }
  if (
    source !== null &&
    source !== undefined &&
    typeof (source as ReadableStream<Uint8Array | string>).getReader === "function"
  ) {
    return {
      isAsync: true,
      stream: source as ReadableStream<Uint8Array | string>,
    };
  }
  if (
    source !== null &&
    source !== undefined &&
    typeof (source as Iterable<Uint8Array | string>)[Symbol.iterator] === "function"
  ) {
    return {
      isAsync: false,
      iter: (source as Iterable<Uint8Array | string>)[Symbol.iterator](),
    };
  }
  if (callback && isNodeReadable(source)) {
    return {
      isAsync: true,
      nodeReadable: source,
    };
  }
  if (
    source !== null &&
    source !== undefined &&
    typeof (source as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator] ===
      "function"
  ) {
    return {
      isAsync: true,
      iter: (source as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator](),
    };
  }
  throw new Error("Incompatible format!");
}

function runSyncCallback(
  iter: Iterator<Uint8Array | string>,
  options: CSVOptions,
  deserialize: CSVDeserializeMap,
  callback: (row: unknown, index: number) => void
): void {
  const machine = new ChunkStreamMachine(options, deserialize, callback);
  let completed = false;
  try {
    while (!completed && !machine.limitReached) {
      const next = iter.next();
      completed = machine.consume(next);
    }
  } finally {
    if (!completed && typeof iter.return === "function") {
      iter.return();
    }
  }
}

function* generateSyncRows(
  iter: Iterator<Uint8Array | string>,
  options: CSVOptions,
  deserialize: CSVDeserializeMap
): IterableIterator<unknown> {
  const batch: Array<unknown> = [];
  const machine = new ChunkStreamMachine(options, deserialize, (row) => {
    batch.push(row);
  }, FIRST_ROW_BATCH_SIZE);
  let completed = false;
  try {
    while (!completed && !machine.limitReached) {
      const next = machine.remainder === undefined
        ? iter.next()
        : { done: false, value: machine.remainder };
      completed = machine.consume(next);
      for (let i = 0; i < batch.length; i++) {
        yield batch[i];
      }
      batch.length = 0;
    }
  } finally {
    if (!completed && typeof iter.return === "function") {
      iter.return();
    }
  }
}

function runNodeReadableCallback(
  readable: NodeReadableLike,
  options: CSVOptions,
  deserialize: CSVDeserializeMap,
  callback: (row: unknown, index: number) => void
): Promise<void> {
  const machine = new ChunkStreamMachine(options, deserialize, callback);
  if (machine.limitReached) {
    readable.pause();
    readable.destroy();
    return Promise.resolve();
  }
  if (readable.readableEnded || readable.destroyed) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      readable.removeListener("data", onData);
      readable.removeListener("end", onEnd);
      readable.removeListener("error", onError);
      readable.removeListener("close", onClose);
    };

    const onData = (chunk: unknown) => {
      if (settled) {return;}
      try {
        machine.consume({ done: false, value: chunk as Uint8Array | string });
      } catch (error) {
        settled = true;
        cleanup();
        readable.pause();
        readable.destroy();
        reject(error);
        return;
      }
      if (machine.limitReached) {
        settled = true;
        cleanup();
        readable.pause();
        readable.destroy();
        resolve();
      }
    };

    const onEnd = () => {
      if (settled) {return;}
      settled = true;
      cleanup();
      try {
        machine.consume({ done: true, value: undefined });
      } catch (error) {
        reject(error);
        return;
      }
      resolve();
    };

    const onError = (err: unknown) => {
      if (settled) {return;}
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = () => {
      if (settled) {return;}
      onEnd();
    };

    readable.on("data", onData);
    readable.once("end", onEnd);
    readable.once("error", onError);
    readable.once("close", onClose);
  });
}

async function runAsyncCallback(
  source: {
    iter?: AsyncIterator<Uint8Array | string>;
    stream?: ReadableStream<Uint8Array | string>;
    nodeReadable?: NodeReadableLike;
  },
  options: CSVOptions,
  deserialize: CSVDeserializeMap,
  callback: (row: unknown, index: number) => void
): Promise<void> {
  if (source.nodeReadable !== undefined) {
    return runNodeReadableCallback(source.nodeReadable, options, deserialize, callback);
  }
  const machine = new ChunkStreamMachine(options, deserialize, callback);
  const reader = source.stream ? source.stream.getReader() : null;
  const iter = source.iter;
  let completed = false;
  try {
    while (!completed && !machine.limitReached) {
      if (reader !== null) {
        const res = await reader.read();
        if (res.done) {completed = machine.consume({ done: true, value: undefined });}
        else if (res.value !== undefined) {completed = machine.consume({ done: false, value: res.value });}
      } else {
        const next = await iter!.next();
        completed = machine.consume(next);
      }
    }
  } finally {
    if (reader !== null) {
      if (!completed) {
        try {await reader.cancel();} catch { /* ignore cancel failures */ }
      }
      reader.releaseLock();
    } else if (!completed && typeof iter!.return === "function") {
      await iter!.return();
    }
  }
}

function generateAsyncRows(
  source: { iter?: AsyncIterator<Uint8Array | string>; stream?: ReadableStream<Uint8Array | string> },
  options: CSVOptions,
  deserialize: CSVDeserializeMap
): AsyncIterableIterator<unknown> {
  const batch: Array<unknown> = [];
  let position = 0;
  let hasThenHeader: boolean | null = options.header === false ? false : null;

  async function* readRows(): AsyncGenerator<unknown> {
    const machine = new ChunkStreamMachine(options, deserialize, (row) => {
      batch.push(row);
    }, FIRST_ROW_BATCH_SIZE);
    const reader = source.stream ? source.stream.getReader() : null;
    const iter = source.iter;
    let completed = false;
    try {
      while (!completed && !machine.limitReached) {
        let next: IteratorResult<Uint8Array | string>;
        if (machine.remainder !== undefined) {
          next = { done: false, value: machine.remainder };
        } else if (reader !== null) {
          const res = await reader.read();
          if (!res.done && res.value === undefined) {continue;}
          next = res.done ? { done: true, value: undefined } : { done: false, value: res.value };
        } else {
          next = await iter!.next();
        }
        completed = machine.consume(next);
        while (position < batch.length) {yield batch[position++];}
        position = 0;
        batch.length = 0;
      }
    } finally {
      batch.length = 0;
      if (reader !== null) {
        if (!completed) {
          try {await reader.cancel();} catch { /* ignore cancel failures */ }
        }
        reader.releaseLock();
      } else if (!completed && typeof iter!.return === "function") {
        await iter!.return();
      }
    }
  }

  const rows = readRows();
  const read = rows.next.bind(rows);
  const finish = rows.return.bind(rows);
  const fail = rows.throw.bind(rows);
  let pending = 0;
  let closing = false;

  // Rows already parsed from this chunk can resolve in one promise. Let the
  // generator serialize overlapping reads and await any row with a then field.
  rows.next = async () => {
    if (!closing && pending === 0 && position < batch.length) {
      const row = batch[position] as object;
      if (hasThenHeader === null) {
        hasThenHeader = typeof row === "object" && row !== null && "then" in row;
      }
      if (!hasThenHeader) {
        position++;
        return { value: row, done: false };
      }
    }
    pending++;
    try {
      return await read();
    } finally {
      pending--;
    }
  };
  rows.return = (value) => {
    closing = true;
    return finish(value);
  };
  rows.throw = (error) => {
    closing = true;
    return fail(error);
  };
  return rows;
}

export function streamCSV(
  source: CSVStreamInput,
  options: CSVOptions,
  deserialize: CSVDeserializeMap,
  callback?: (row: unknown, index: number) => void
): IterableIterator<unknown> | AsyncIterableIterator<unknown> | void | Promise<void> {
  if (
    callback && source instanceof Uint8Array && source.length < DETECT_SAMPLE_LIMIT &&
    options.skip === undefined && options.limit === undefined &&
    (!options.newline || !options.delimiter)
  ) {
    // A complete input shorter than the detection sample would only parse at EOF.
    const bytes = stripLeadingBOMBytes(source);
    if (hasNonBlankByte(bytes)) {parseBytes(bytes, resolveOptionsFromBytes(bytes, options), deserialize, callback);}
    return;
  }
  const classified = classifySource(source, callback !== undefined, options);
  if (classified.isAsync) {
    return callback
      ? runAsyncCallback(classified, options, deserialize, callback)
      : generateAsyncRows(classified, options, deserialize);
  }
  return callback
    ? runSyncCallback(classified.iter, options, deserialize, callback)
    : generateSyncRows(classified.iter, options, deserialize);
}
