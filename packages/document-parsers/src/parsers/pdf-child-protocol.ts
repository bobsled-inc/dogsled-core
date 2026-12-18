import type { PdfWorkerResponse } from './pdf-extract.js';
import {
  MAX_OUTLINE_ENTRIES,
  MAX_OUTLINE_TITLE_BYTES,
  validOutline,
  validPageOffsets,
} from './pdf-structure.js';
import type { PdfOutlineEntry } from './pdf-structure.js';

/**
 * The framing between the parser and its child process, on a pipe at file
 * descriptor 3. Request: a 4-byte big-endian header length, a JSON header and
 * the PDF bytes. Response: a 4-byte big-endian length and a fixed binary
 * result (see `encodeResponse`). Nothing goes through Node's IPC channel, and
 * the parent never builds an object graph from bytes the child chose.
 */

/** The argument that tells the bundled program it runs as a child process. */
export const PDF_CHILD_FLAG = '--dogsled-pdf-child';

/** Largest request header the child accepts. */
export const MAX_REQUEST_HEADER_BYTES = 4_096;

/** Most character map names a response carries, and the longest name. */
export const MAX_RESPONSE_CMAPS = 5;
const MAX_CMAP_NAME_BYTES = 64;
const CMAP_NAME = /^[A-Za-z0-9-]{1,64}$/;
const MAX_FRAME_BYTES = 2 ** 31;
/** An outline entry: page (u32), depth (u8), title length (u16) and the title. */
const OUTLINE_ENTRY_HEAD_BYTES = 7;

export interface ChildRequestHeader {
  readonly byteLength: number;
  readonly maxPages: number;
  readonly maxTextChars: number;
}

const STATUS_PARSED = 1;
const STATUS_ERROR = 2;
const REASONS = ['encrypted', 'corrupt', 'pages', 'text'] as const;

/**
 * Largest response the parent accepts: the text in UTF-8, at most three bytes
 * for each UTF-16 unit the character limit allows, four bytes for each page
 * start, a full outline, plus room for the other fields; never more than 2
 * GiB, so the 4-byte length can always pass it.
 */
export function maxResponseBytes(maxTextChars: number, maxPages: number): number {
  const outline = MAX_OUTLINE_ENTRIES * (OUTLINE_ENTRY_HEAD_BYTES + MAX_OUTLINE_TITLE_BYTES);
  return Math.min(maxTextChars * 4 + maxPages * 4 + outline + 64 * 1024, MAX_FRAME_BYTES);
}

export function frameLength(length: number): Buffer {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(length);
  return prefix;
}

/**
 * Parsed: status byte, guarded byte, page count (u32), unreadable characters
 * (u32), name count (u8, at most 5), each name as a length byte (1 to 64) and
 * ASCII, then the text as a u32 byte length and UTF-8, the page starts as a
 * u32 count (equal to the page count) and that many u32 values, and the
 * outline as a u16 count (at most 500) and, for each entry, the page (u32),
 * the depth (u8), the title as a u16 byte length and UTF-8.
 * Error: status byte and reason byte.
 */
export function encodeResponse(response: PdfWorkerResponse): Buffer {
  if (response.status === 'error') {
    return Buffer.from([STATUS_ERROR, REASONS.indexOf(response.reason) + 1]);
  }
  const names = response.missingCMaps
    .filter((name) => CMAP_NAME.test(name))
    .slice(0, MAX_RESPONSE_CMAPS)
    .map((name) => Buffer.from(name, 'ascii'));
  const text = Buffer.from(response.text, 'utf8');
  const head = Buffer.alloc(11);
  head[0] = STATUS_PARSED;
  head[1] = response.guarded ? 1 : 0;
  head.writeUInt32BE(Math.min(response.pageCount, 0xffff_ffff), 2);
  head.writeUInt32BE(Math.min(response.unreadableChars, 0xffff_ffff), 6);
  head[10] = names.length;
  const parts: Buffer[] = [head];
  for (const name of names) parts.push(Buffer.from([name.length]), name);
  parts.push(frameLength(text.length), text, frameLength(response.pageOffsets.length));
  const offsets = Buffer.alloc(response.pageOffsets.length * 4);
  response.pageOffsets.forEach((offset, index) => offsets.writeUInt32BE(offset, index * 4));
  parts.push(offsets, encodeOutline(response.outline));
  return Buffer.concat(parts);
}

function encodeOutline(outline: readonly PdfOutlineEntry[]): Buffer {
  const kept = outline.slice(0, MAX_OUTLINE_ENTRIES);
  const parts: Buffer[] = [Buffer.alloc(2)];
  parts[0]!.writeUInt16BE(kept.length);
  for (const entry of kept) {
    const title = Buffer.from(entry.title, 'utf8');
    const head = Buffer.alloc(OUTLINE_ENTRY_HEAD_BYTES);
    head.writeUInt32BE(entry.page, 0);
    head[4] = entry.depth;
    head.writeUInt16BE(title.length, 5);
    parts.push(head, title);
  }
  return Buffer.concat(parts);
}

/**
 * Reads a response written by `encodeResponse`. Every length is checked
 * against the frame before it is used, and the frame must be consumed
 * exactly; anything else is undefined.
 */
export function decodeResponse(
  frame: Buffer,
  maxTextChars: number,
  maxPages: number
): PdfWorkerResponse | undefined {
  if (frame.length === 2 && frame[0] === STATUS_ERROR) {
    const reason = REASONS[(frame[1] ?? 0) - 1];
    return reason ? { status: 'error', reason } : undefined;
  }
  if (frame.length < 21 || frame[0] !== STATUS_PARSED || frame[1] !== 1) return undefined;
  const pageCount = frame.readUInt32BE(2);
  if (pageCount > maxPages) return undefined;
  const unreadableChars = frame.readUInt32BE(6);
  const count = frame[10]!;
  if (count > MAX_RESPONSE_CMAPS) return undefined;
  let at = 11;
  const missingCMaps: string[] = [];
  for (let index = 0; index < count; index += 1) {
    if (at + 1 > frame.length) return undefined;
    const length = frame[at]!;
    at += 1;
    if (length < 1 || length > MAX_CMAP_NAME_BYTES || at + length > frame.length) return undefined;
    const name = frame.toString('latin1', at, at + length);
    if (!CMAP_NAME.test(name)) return undefined;
    missingCMaps.push(name);
    at += length;
  }
  if (at + 4 > frame.length) return undefined;
  const textBytes = frame.readUInt32BE(at);
  at += 4;
  if (at + textBytes > frame.length) return undefined;
  const text = frame.toString('utf8', at, at + textBytes);
  if (text.length > maxTextChars * 2) return undefined;
  at += textBytes;
  if (at + 4 > frame.length) return undefined;
  const offsetCount = frame.readUInt32BE(at);
  at += 4;
  if (offsetCount !== pageCount || at + offsetCount * 4 + 2 > frame.length) return undefined;
  const pageOffsets: number[] = [];
  for (let index = 0; index < offsetCount; index += 1) {
    pageOffsets.push(frame.readUInt32BE(at + index * 4));
  }
  if (!validPageOffsets(pageOffsets, pageCount, text.length)) return undefined;
  at += offsetCount * 4;
  const outlineCount = frame.readUInt16BE(at);
  at += 2;
  if (outlineCount > MAX_OUTLINE_ENTRIES) return undefined;
  const outline: PdfOutlineEntry[] = [];
  for (let index = 0; index < outlineCount; index += 1) {
    if (at + OUTLINE_ENTRY_HEAD_BYTES > frame.length) return undefined;
    const page = frame.readUInt32BE(at);
    const depth = frame[at + 4]!;
    const titleBytes = frame.readUInt16BE(at + 5);
    at += OUTLINE_ENTRY_HEAD_BYTES;
    if (titleBytes > MAX_OUTLINE_TITLE_BYTES || at + titleBytes > frame.length) return undefined;
    outline.push({ title: frame.toString('utf8', at, at + titleBytes), page, depth });
    at += titleBytes;
  }
  if (at !== frame.length || !validOutline(outline, pageCount)) return undefined;
  return {
    status: 'parsed',
    text,
    pageCount,
    pageOffsets,
    outline,
    unreadableChars,
    missingCMaps,
    guarded: true,
  };
}

/**
 * Collects one length-prefixed frame from a stream of chunks into a single
 * buffer sized from the prefix, so a sender that writes one byte at a time
 * costs the receiver no more memory than the frame itself.
 */
export class FrameReader {
  private readonly prefix = Buffer.alloc(4);
  private prefixRead = 0;
  private body: Buffer | undefined;
  private bodyRead = 0;

  constructor(private readonly maxBytes: number) {}

  /** Adds a chunk: the full frame when complete, 'more' to wait, or 'invalid'. */
  push(chunk: Buffer): Buffer | 'more' | 'invalid' {
    let at = 0;
    if (this.body === undefined) {
      const take = Math.min(4 - this.prefixRead, chunk.length);
      chunk.copy(this.prefix, this.prefixRead, 0, take);
      this.prefixRead += take;
      at = take;
      if (this.prefixRead < 4) return 'more';
      const length = this.prefix.readUInt32BE(0);
      if (length > this.maxBytes) return 'invalid';
      this.body = Buffer.allocUnsafe(length);
    }
    const remaining = chunk.length - at;
    if (this.bodyRead + remaining > this.body.length) return 'invalid';
    chunk.copy(this.body, this.bodyRead, at);
    this.bodyRead += remaining;
    return this.bodyRead === this.body.length ? this.body : 'more';
  }
}
