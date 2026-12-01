/**
 * The framing between the parser and its child process, on a pipe at file
 * descriptor 3. Request: a 4-byte big-endian header length, a JSON header and
 * the PDF bytes. Response: a 4-byte big-endian length and a V8-serialized
 * result. Nothing goes through Node's IPC channel.
 */

/** The argument that tells the bundled program it runs as a child process. */
export const PDF_CHILD_FLAG = '--dogsled-pdf-child';

/** Largest request header the child accepts. */
export const MAX_REQUEST_HEADER_BYTES = 4_096;

export interface ChildRequestHeader {
  readonly byteLength: number;
  readonly maxPages: number;
  readonly maxTextChars: number;
}

/**
 * Largest response the parent accepts: the text, which the parent caps at
 * twice the character limit and V8 stores in at most two bytes a character,
 * plus room for the other fields.
 */
export function maxResponseBytes(maxTextChars: number): number {
  return maxTextChars * 4 + 64 * 1024;
}

export function frameLength(length: number): Buffer {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(length);
  return prefix;
}
