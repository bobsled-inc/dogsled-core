import type { PdfWorkerResponse } from './pdf-extract.js';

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
 * for each UTF-16 unit the character limit allows, plus room for the other
 * fields; never more than 2 GiB, so the 4-byte length can always pass it.
 */
export function maxResponseBytes(maxTextChars: number): number {
  return Math.min(maxTextChars * 4 + 64 * 1024, MAX_FRAME_BYTES);
}

export function frameLength(length: number): Buffer {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(length);
  return prefix;
}

/**
 * Parsed: status byte, guarded byte, page count (u32), unreadable characters
 * (u32), name count (u8, at most 5), each name as a length byte (1 to 64) and
 * ASCII, then the text as a u32 byte length and UTF-8.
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
  parts.push(frameLength(text.length), text);
  return Buffer.concat(parts);
}

/**
 * Reads a response written by `encodeResponse`. Every length is checked
 * against the frame before it is used, and the frame must be consumed
 * exactly; anything else is undefined.
 */
export function decodeResponse(frame: Buffer, maxTextChars: number): PdfWorkerResponse | undefined {
  if (frame.length === 2 && frame[0] === STATUS_ERROR) {
    const reason = REASONS[(frame[1] ?? 0) - 1];
    return reason ? { status: 'error', reason } : undefined;
  }
  if (frame.length < 15 || frame[0] !== STATUS_PARSED || frame[1] !== 1) return undefined;
  const pageCount = frame.readUInt32BE(2);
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
  if (at + textBytes !== frame.length) return undefined;
  const text = frame.toString('utf8', at, at + textBytes);
  if (text.length > maxTextChars * 2) return undefined;
  return { status: 'parsed', text, pageCount, unreadableChars, missingCMaps, guarded: true };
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
