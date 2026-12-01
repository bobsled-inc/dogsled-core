/**
 * Just enough of the PDF object syntax to walk dictionaries: an index of
 * `N G obj` objects, including those packed in compressed object streams, and
 * a lexer that reads one value. Strings are skipped, not decoded.
 *
 * Every read is bounded: an object is lexed only up to the next object header
 * or a fixed span, containers hold a capped number of items, and the lexing
 * of a whole document is charged to a work budget.
 */

export interface PdfDecodedStream {
  readonly text: string;
  readonly objectNumber: number | undefined;
  /** Where the stream body starts in the file. */
  readonly filePosition: number;
}

export type PdfValue =
  | { readonly kind: 'dict'; readonly entries: ReadonlyMap<string, PdfValue> }
  | { readonly kind: 'array'; readonly items: readonly PdfValue[] }
  | { readonly kind: 'name'; readonly value: string }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'ref'; readonly objectNumber: number }
  | { readonly kind: 'other' };

/** Work done while reading fonts, checked against `PDF_FONT_WORK_LIMITS`. */
export interface PdfFontWork {
  lexedChars: number;
  cmapEntries: number;
  fontMapEntries: number;
  pagesVisited: number;
  formsVisited: number;
}

export const PDF_FONT_WORK_LIMITS = {
  maxIndexedObjects: 1_000_000,
  maxObjectSpan: 64 * 1024,
  maxLexedChars: 32 * 1024 * 1024,
  maxContainerItems: 4_096,
  maxCMapEntries: 0x40000,
  maxFontMapEntries: 100_000,
  maxPages: 100_000,
} as const;

export function newFontWork(): PdfFontWork {
  return { lexedChars: 0, cmapEntries: 0, fontMapEntries: 0, pagesVisited: 0, formsVisited: 0 };
}

/** Thrown when reading fonts would pass a work limit; callers fall back to plain decoding. */
export class PdfFontWorkLimitError extends Error {}

const MAX_NESTING = 32;
const MAX_REF_CHAIN = 16;
const MAX_NUMBER_LENGTH = 64;
const OTHER: PdfValue = { kind: 'other' };

class PdfSyntaxError extends Error {}

export interface ObjectHeader {
  readonly objectNumber: number;
  readonly offset: number;
}

/** `N G obj` headers in file order; `offset` is the first character after `obj`. */
export function findObjectHeaders(raw: string): ObjectHeader[] {
  const headers: ObjectHeader[] = [];
  const headerRe = /(?<!\d)(\d{1,10})\s+\d{1,5}\s+obj\b/g;
  let match: RegExpExecArray | null;
  while (
    headers.length < PDF_FONT_WORK_LIMITS.maxIndexedObjects &&
    (match = headerRe.exec(raw)) !== null
  ) {
    headers.push({ objectNumber: Number(match[1]), offset: headerRe.lastIndex });
  }
  return headers;
}

/** Object number of the last header before `offset`, if any. */
export function ownerObjectNumber(
  headers: readonly ObjectHeader[],
  offset: number
): number | undefined {
  let low = 0;
  let high = headers.length - 1;
  let found: number | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (headers[mid]!.offset <= offset) {
      found = headers[mid]!.objectNumber;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

interface ObjectSource {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** File position that orders versions of one object: the last one wins. */
  readonly filePosition: number;
}

export class PdfObjects {
  private readonly sources = new Map<number, ObjectSource>();
  private readonly parsed = new Map<number, PdfValue>();
  private readonly streamPositions = new Map<number, number>();
  readonly streams = new Map<number, string>();

  constructor(
    raw: string,
    headers: readonly ObjectHeader[],
    streamRanges: readonly (readonly [number, number])[],
    decoded: readonly PdfDecodedStream[],
    private readonly work: PdfFontWork
  ) {
    let range = 0;
    for (const [index, header] of headers.entries()) {
      while (range < streamRanges.length && streamRanges[range]![1] <= header.offset) range += 1;
      const inside = range < streamRanges.length && streamRanges[range]![0] <= header.offset;
      if (inside) continue;
      const next = headers[index + 1]?.offset ?? raw.length;
      this.setSource(header.objectNumber, raw, header.offset, next, header.offset);
    }
    for (const stream of decoded) {
      if (stream.objectNumber === undefined) continue;
      this.streams.set(stream.objectNumber, stream.text);
      this.streamPositions.set(stream.objectNumber, stream.filePosition);
    }
    for (const [objectNumber, text] of this.streams) {
      try {
        this.indexObjectStream(objectNumber, text);
      } catch (error) {
        if (!(error instanceof PdfSyntaxError)) throw error;
      }
    }
  }

  private setSource(
    objectNumber: number,
    text: string,
    start: number,
    end: number,
    filePosition: number
  ): void {
    const existing = this.sources.get(objectNumber);
    if (existing && existing.filePosition > filePosition) return;
    if (!existing && this.sources.size >= PDF_FONT_WORK_LIMITS.maxIndexedObjects) return;
    const bounded = Math.min(end, start + PDF_FONT_WORK_LIMITS.maxObjectSpan);
    this.sources.set(objectNumber, { text, start, end: bounded, filePosition });
  }

  private indexObjectStream(objectNumber: number, text: string): void {
    const dict = this.get(objectNumber);
    if (nameOf(entry(dict, 'Type')) !== 'ObjStm') return;
    const count = numberOf(entry(dict, 'N'));
    const first = numberOf(entry(dict, 'First'));
    if (count === undefined || first === undefined || first > text.length) return;
    const filePosition = this.streamPositions.get(objectNumber) ?? 0;
    const lexer = this.lexer(text, 0, first);
    const entries: [number, number][] = [];
    for (let i = 0; i < count && entries.length < PDF_FONT_WORK_LIMITS.maxIndexedObjects; i += 1) {
      const num = lexer.readValue(0);
      const offset = lexer.readValue(0);
      if (num?.kind !== 'number' || offset?.kind !== 'number') break;
      entries.push([num.value, first + offset.value]);
    }
    lexer.charge();
    for (const [index, [num, start]] of entries.entries()) {
      const end = entries[index + 1]?.[1] ?? text.length;
      this.setSource(num, text, start, end > start ? end : text.length, filePosition);
    }
  }

  objectNumbers(): IterableIterator<number> {
    return this.sources.keys();
  }

  /** Whether the object's text mentions `pattern`, without parsing it. */
  mentions(objectNumber: number, pattern: RegExp): boolean {
    const source = this.sources.get(objectNumber);
    if (!source) return false;
    this.charge(source.end - source.start);
    return pattern.test(source.text.slice(source.start, source.end));
  }

  get(objectNumber: number): PdfValue {
    const cached = this.parsed.get(objectNumber);
    if (cached) return cached;
    const source = this.sources.get(objectNumber);
    let value = OTHER;
    if (source) {
      const lexer = this.lexer(source.text, source.start, source.end);
      try {
        value = lexer.readValue(0) ?? OTHER;
      } catch (error) {
        if (!(error instanceof PdfSyntaxError)) throw error;
      } finally {
        lexer.charge();
      }
    }
    this.parsed.set(objectNumber, value);
    return value;
  }

  resolve(value: PdfValue | undefined): PdfValue | undefined {
    let current = value;
    for (let hops = 0; current?.kind === 'ref'; hops += 1) {
      if (hops >= MAX_REF_CHAIN) return undefined;
      current = this.get(current.objectNumber);
    }
    return current;
  }

  private lexer(text: string, start: number, end: number): Lexer {
    return new Lexer(text.slice(start, end), (chars) => this.charge(chars));
  }

  private charge(chars: number): void {
    this.work.lexedChars += chars;
    if (this.work.lexedChars > PDF_FONT_WORK_LIMITS.maxLexedChars) {
      throw new PdfFontWorkLimitError('PDF font structures exceed the lexing budget');
    }
  }
}

export function entry(value: PdfValue | undefined, key: string): PdfValue | undefined {
  return value?.kind === 'dict' ? value.entries.get(key) : undefined;
}

export function nameOf(value: PdfValue | undefined): string | undefined {
  return value?.kind === 'name' ? value.value : undefined;
}

function numberOf(value: PdfValue | undefined): number | undefined {
  return value?.kind === 'number' && Number.isInteger(value.value) && value.value >= 0
    ? value.value
    : undefined;
}

function isWhitespace(char: string | undefined): boolean {
  return (
    char === ' ' ||
    char === '\n' ||
    char === '\r' ||
    char === '\t' ||
    char === '\f' ||
    char === '\0'
  );
}

function isDelimiter(char: string | undefined): boolean {
  return char !== undefined && '()<>[]{}/%'.includes(char);
}

export function decodePdfName(name: string): string {
  return name.replace(/#([\da-fA-F]{2})/g, (_match, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16))
  );
}

/** Reads one PDF object value from a bounded slice; enough of the syntax to walk dictionaries. */
class Lexer {
  private pos = 0;
  private charged = 0;

  constructor(
    private readonly src: string,
    private readonly onCharge: (chars: number) => void
  ) {}

  /** Charges the characters read since the last charge to the work budget. */
  charge(): void {
    this.onCharge(this.pos - this.charged);
    this.charged = this.pos;
  }

  readValue(depth: number): PdfValue | undefined {
    if (depth > MAX_NESTING) throw new PdfSyntaxError('PDF object nesting is too deep');
    this.skipWhitespace();
    const char = this.src[this.pos];
    if (char === undefined || char === ']' || char === '>') return undefined;
    if (char === '<' && this.src[this.pos + 1] === '<') return this.readDict(depth);
    if (char === '<') return this.skipPast('>');
    if (char === '[') return this.readArray(depth);
    if (char === '(') return this.skipLiteralString();
    if (char === '/') return { kind: 'name', value: decodePdfName(this.readToken(1)) };
    if (isDelimiter(char)) {
      this.pos += 1;
      return OTHER;
    }
    const token = this.readToken(0);
    if (token.length > MAX_NUMBER_LENGTH || !/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(token)) {
      return OTHER;
    }
    const value = Number(token);
    if (/^\d+$/.test(token)) {
      const save = this.pos;
      this.skipWhitespace();
      const generation = this.readToken(0);
      this.skipWhitespace();
      if (/^\d{1,5}$/.test(generation) && this.src[this.pos] === 'R') {
        const after = this.src[this.pos + 1];
        if (after === undefined || isWhitespace(after) || isDelimiter(after)) {
          this.pos += 1;
          return { kind: 'ref', objectNumber: value };
        }
      }
      this.pos = save;
    }
    return { kind: 'number', value };
  }

  private readDict(depth: number): PdfValue {
    this.pos += 2;
    const entries = new Map<string, PdfValue>();
    while (entries.size < PDF_FONT_WORK_LIMITS.maxContainerItems) {
      this.skipWhitespace();
      if (this.src.startsWith('>>', this.pos)) {
        this.pos += 2;
        break;
      }
      const key = this.readValue(depth + 1);
      if (key?.kind !== 'name') break;
      const value = this.readValue(depth + 1);
      if (value === undefined) break;
      entries.set(key.value, value);
    }
    return { kind: 'dict', entries };
  }

  private readArray(depth: number): PdfValue {
    this.pos += 1;
    const items: PdfValue[] = [];
    while (items.length < PDF_FONT_WORK_LIMITS.maxContainerItems) {
      const item = this.readValue(depth + 1);
      if (item === undefined) break;
      items.push(item);
    }
    if (this.src[this.pos] === ']') this.pos += 1;
    return { kind: 'array', items };
  }

  private skipPast(terminator: string): PdfValue {
    const end = this.src.indexOf(terminator, this.pos + 1);
    this.pos = end < 0 ? this.src.length : end + terminator.length;
    return OTHER;
  }

  private skipLiteralString(): PdfValue {
    let nesting = 0;
    for (; this.pos < this.src.length; this.pos += 1) {
      const char = this.src[this.pos];
      if (char === '\\') {
        this.pos += 1;
      } else if (char === '(') {
        nesting += 1;
      } else if (char === ')') {
        nesting -= 1;
        if (nesting === 0) {
          this.pos += 1;
          break;
        }
      }
    }
    return OTHER;
  }

  private readToken(skip: number): string {
    const start = this.pos + skip;
    let end = start;
    while (end < this.src.length && !isWhitespace(this.src[end]) && !isDelimiter(this.src[end])) {
      end += 1;
    }
    this.pos = end;
    return this.src.slice(start, end);
  }

  private skipWhitespace(): void {
    for (;;) {
      while (isWhitespace(this.src[this.pos])) this.pos += 1;
      if (this.src[this.pos] !== '%') return;
      while (
        this.pos < this.src.length &&
        this.src[this.pos] !== '\n' &&
        this.src[this.pos] !== '\r'
      ) {
        this.pos += 1;
      }
    }
  }
}
