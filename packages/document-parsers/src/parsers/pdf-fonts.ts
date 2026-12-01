/**
 * Font Unicode maps for PDF text extraction.
 *
 * Strings in a content stream hold font codes, not characters. A font's
 * `/ToUnicode` CMap says which characters those codes stand for; subset fonts
 * from office and publishing tools rely on it. This module indexes the PDF's
 * objects (including compressed object streams), finds the fonts each content
 * stream can select, and decodes codes through their maps. Anything it cannot
 * read leaves the stream to the parser's plain byte decoding.
 */

import { codeKey, parseToUnicodeCMap } from './pdf-cmap.js';
import type { CodeRange, ToUnicodeCMap } from './pdf-cmap.js';
import {
  decodePdfName,
  entry,
  nameOf,
  newFontWork,
  PDF_FONT_WORK_LIMITS,
  PdfObjects,
} from './pdf-objects.js';
import type { ObjectHeader, PdfDecodedStream, PdfFontWork, PdfValue } from './pdf-objects.js';

export interface PdfFont {
  /** Type 0 fonts read codes by the CMap's codespace; simple fonts read one byte per code. */
  readonly composite: boolean;
  readonly codespace: readonly CodeRange[];
  readonly unicode: ReadonlyMap<number, string>;
}

export type PdfFontMap = ReadonlyMap<string, PdfFont>;

/** Fonts a content stream can select, and the page or form whose streams share font state. */
export interface StreamFonts {
  readonly fonts: PdfFontMap;
  readonly group: number;
}

const MAX_TREE_DEPTH = 32;
const MAX_FONTS_PER_DICT = 1_024;
const MAX_GRAPHICS_STATE_DEPTH = 256;
const MAX_UNREADABLE_SHARE = 0.5;
const MIN_UNREADABLE_CHARS = 20;
const PAGE_TYPE_RE = /\/Type\s*\/Page(?![A-Za-z0-9])/;
const EMPTY_FONTS: PdfFontMap = new Map();
const CONTENT_DELIMITERS = '()<>[]{}/%';

/**
 * Fonts per content stream object number. Returns an empty map when the
 * document structure cannot be read or passes a work limit, so extraction
 * keeps its plain decoding.
 */
export function resolveContentStreamFonts(
  raw: string,
  headers: readonly ObjectHeader[],
  streamRanges: readonly (readonly [number, number])[],
  streams: readonly PdfDecodedStream[],
  work: PdfFontWork = newFontWork()
): Map<number, StreamFonts> {
  try {
    const objects = new PdfObjects(raw, headers, streamRanges, streams, work);
    return new FontResolver(objects, work).resolve();
  } catch {
    return new Map();
  }
}

class FontResolver {
  private readonly fonts = new Map<number, PdfFont | null>();
  private readonly cmaps = new Map<number, ToUnicodeCMap | null>();
  private readonly fontMaps = new Map<string, PdfFontMap>();
  private readonly streamFonts = new Map<number, StreamFonts>();
  private readonly visitedForms = new Set<number>();

  constructor(
    private readonly objects: PdfObjects,
    private readonly work: PdfFontWork
  ) {}

  resolve(): Map<number, StreamFonts> {
    for (const objectNumber of [...this.objects.objectNumbers()]) {
      if (this.work.pagesVisited >= PDF_FONT_WORK_LIMITS.maxPages) break;
      if (!this.objects.mentions(objectNumber, PAGE_TYPE_RE)) continue;
      const page = this.objects.get(objectNumber);
      if (nameOf(entry(page, 'Type')) !== 'Page') continue;
      this.work.pagesVisited += 1;
      const resources = this.inheritedResources(page);
      const fonts = this.fontMap(resources);
      for (const stream of this.contentStreams(entry(page, 'Contents'))) {
        if (!this.streamFonts.has(stream)) {
          this.streamFonts.set(stream, { fonts, group: objectNumber });
        }
      }
      this.visitForms(resources, fonts, 0);
    }
    return this.streamFonts;
  }

  /** The page's own or inherited `/Resources` value, still unresolved so it can key a cache. */
  private inheritedResources(page: PdfValue): PdfValue | undefined {
    let node: PdfValue | undefined = page;
    for (let depth = 0; node?.kind === 'dict' && depth < MAX_TREE_DEPTH; depth += 1) {
      const resources = entry(node, 'Resources');
      if (resources) return resources;
      node = this.objects.resolve(entry(node, 'Parent'));
    }
    return undefined;
  }

  private contentStreams(contents: PdfValue | undefined): number[] {
    if (contents?.kind === 'ref') {
      const target = this.objects.get(contents.objectNumber);
      if (target.kind !== 'array') return [contents.objectNumber];
      contents = target;
    }
    if (contents?.kind !== 'array') return [];
    return contents.items.flatMap((item) => (item.kind === 'ref' ? [item.objectNumber] : []));
  }

  private visitForms(resourcesValue: PdfValue | undefined, fonts: PdfFontMap, depth: number): void {
    if (depth >= MAX_TREE_DEPTH) return;
    const resources = this.objects.resolve(resourcesValue);
    const xobjects = this.objects.resolve(entry(resources, 'XObject'));
    if (xobjects?.kind !== 'dict') return;
    for (const ref of xobjects.entries.values()) {
      if (ref.kind !== 'ref' || this.visitedForms.has(ref.objectNumber)) continue;
      this.visitedForms.add(ref.objectNumber);
      const form = this.objects.get(ref.objectNumber);
      if (nameOf(entry(form, 'Subtype')) !== 'Form') continue;
      this.work.formsVisited += 1;
      const own = entry(form, 'Resources');
      const formFonts = own ? this.fontMap(own) : fonts;
      if (!this.streamFonts.has(ref.objectNumber)) {
        this.streamFonts.set(ref.objectNumber, { fonts: formFonts, group: ref.objectNumber });
      }
      this.visitForms(own ?? resourcesValue, formFonts, depth + 1);
    }
  }

  /** Font map for a `/Resources` value, shared by every page that uses the same object. */
  private fontMap(resourcesValue: PdfValue | undefined): PdfFontMap {
    const resources = this.objects.resolve(resourcesValue);
    const fontValue = entry(resources, 'Font');
    let key: string | undefined;
    if (fontValue?.kind === 'ref') key = `font:${fontValue.objectNumber}`;
    else if (resourcesValue?.kind === 'ref') key = `resources:${resourcesValue.objectNumber}`;
    const cached = key === undefined ? undefined : this.fontMaps.get(key);
    if (cached) return cached;
    const map = this.buildFontMap(this.objects.resolve(fontValue));
    if (key !== undefined) this.fontMaps.set(key, map);
    return map;
  }

  private buildFontMap(fontDict: PdfValue | undefined): PdfFontMap {
    if (fontDict?.kind !== 'dict') return EMPTY_FONTS;
    const map = new Map<string, PdfFont>();
    for (const [name, value] of fontDict.entries) {
      if (map.size >= MAX_FONTS_PER_DICT) break;
      if (this.work.fontMapEntries >= PDF_FONT_WORK_LIMITS.maxFontMapEntries) break;
      this.work.fontMapEntries += 1;
      const font = this.font(value);
      if (font) map.set(name, font);
    }
    return map;
  }

  private font(value: PdfValue): PdfFont | null {
    if (value.kind !== 'ref') return this.buildFont(value);
    const cached = this.fonts.get(value.objectNumber);
    if (cached !== undefined) return cached;
    const font = this.buildFont(this.objects.get(value.objectNumber));
    this.fonts.set(value.objectNumber, font);
    return font;
  }

  private buildFont(value: PdfValue | undefined): PdfFont | null {
    const toUnicode = entry(value, 'ToUnicode');
    if (toUnicode?.kind !== 'ref') return null;
    const cmap = this.cmap(toUnicode.objectNumber);
    if (!cmap) return null;
    return { composite: nameOf(entry(value, 'Subtype')) === 'Type0', ...cmap };
  }

  private cmap(objectNumber: number): ToUnicodeCMap | null {
    const cached = this.cmaps.get(objectNumber);
    if (cached !== undefined) return cached;
    const text = this.objects.streams.get(objectNumber);
    const parsed = text === undefined ? null : parseToUnicodeCMap(text, this.work);
    const cmap = parsed && parsed.unicode.size > 0 ? parsed : null;
    this.cmaps.set(objectNumber, cmap);
    return cmap;
  }
}

/**
 * Decodes the bytes of a shown string through the font's Unicode map, up to
 * `maxChars`. A simple font reads one byte per code and keeps the byte's
 * Latin-1 character for a code with no mapping. Returns `undefined` when a
 * composite font maps none of the codes, so the caller keeps the old decoding.
 */
export function decodeWithFont(
  bytes: Uint8Array,
  font: PdfFont,
  maxChars: number
): string | undefined {
  let out = '';
  let mappedAny = false;
  for (let i = 0; i < bytes.length && out.length <= maxChars;) {
    const length = font.composite ? Math.min(codeLength(bytes, i, font), bytes.length - i) : 1;
    let code = 0;
    for (let j = 0; j < length; j += 1) code = code * 256 + bytes[i + j]!;
    const mapped = font.unicode.get(codeKey(length, code));
    if (mapped !== undefined) {
      out += mapped;
      mappedAny = true;
    } else if (!font.composite) {
      out += String.fromCharCode(code);
    }
    i += length;
  }
  return font.composite && !mappedAny && bytes.length > 0 ? undefined : out;
}

function codeLength(bytes: Uint8Array, start: number, font: PdfFont): number {
  for (const range of font.codespace) {
    const length = range.low.length;
    if (start + length > bytes.length) continue;
    let inside = true;
    for (let j = 0; j < length && inside; j += 1) {
      const byte = bytes[start + j]!;
      inside = byte >= range.low[j]! && byte <= range.high[j]!;
    }
    if (inside) return length;
  }
  return font.codespace.length > 0 ? 1 : 2;
}

export interface FontSwitch {
  readonly offset: number;
  readonly font: PdfFont | undefined;
}

/**
 * Positions in a content stream where the current font changes, through `Tf`
 * or by restoring a saved graphics state with `Q`, starting from `initial`
 * (the font a previous content stream of the same page ended with). One
 * linear pass; strings are skipped so text that looks like an operator does
 * not count.
 */
export function findFontSwitches(
  content: string,
  fonts: PdfFontMap,
  initial: PdfFont | undefined
): { switches: FontSwitch[]; last: PdfFont | undefined } {
  const switches: FontSwitch[] = [{ offset: -1, font: initial }];
  const saved: (PdfFont | undefined)[] = [];
  let previous = '';
  let beforePrevious = '';
  let current = initial;
  for (let pos = 0; pos < content.length;) {
    const char = content[pos]!;
    if (isSpace(char)) {
      pos += 1;
      continue;
    }
    if (char === '(' || char === '<' || char === '>' || char === '[' || char === ']') {
      pos = char === '(' ? skipLiteralString(content, pos) : skipHexOrBracket(content, pos);
      previous = beforePrevious = '';
      continue;
    }
    const start = pos;
    pos += 1;
    while (pos < content.length && !isSpace(content[pos]!) && !isDelimiter(content[pos]!)) {
      pos += 1;
    }
    const token = content.slice(start, pos);
    if (token === 'Tf' && beforePrevious.startsWith('/')) {
      current = fonts.get(decodePdfName(beforePrevious.slice(1)));
      switches.push({ offset: start, font: current });
    } else if (token === 'q' && saved.length < MAX_GRAPHICS_STATE_DEPTH) {
      saved.push(current);
    } else if (token === 'Q' && saved.length > 0) {
      current = saved.pop();
      switches.push({ offset: start, font: current });
    }
    beforePrevious = previous;
    previous = token;
  }
  return { switches, last: current };
}

function isSpace(char: string): boolean {
  return (
    char === ' ' ||
    char === '\n' ||
    char === '\r' ||
    char === '\t' ||
    char === '\f' ||
    char === '\0'
  );
}

function isDelimiter(char: string): boolean {
  return CONTENT_DELIMITERS.includes(char);
}

function skipHexOrBracket(content: string, start: number): number {
  if (content[start] !== '<' || content[start + 1] === '<') return start + 1;
  const end = content.indexOf('>', start);
  return end < 0 ? content.length : end + 1;
}

function skipLiteralString(content: string, start: number): number {
  let nesting = 0;
  for (let pos = start; pos < content.length; pos += 1) {
    const char = content[pos];
    if (char === '\\') {
      pos += 1;
    } else if (char === '(') {
      nesting += 1;
    } else if (char === ')') {
      nesting -= 1;
      if (nesting === 0) return pos + 1;
    }
  }
  return content.length;
}

/** The font in effect at `offset`, given switches in stream order. */
export function fontAt(switches: readonly FontSwitch[], offset: number): PdfFont | undefined {
  let low = 0;
  let high = switches.length - 1;
  let found: PdfFont | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (switches[mid]!.offset < offset) {
      found = switches[mid]!.font;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/**
 * Number of characters in one shown text run that cannot be text (controls,
 * private-use codes, the replacement character) when they are most of the
 * run, else 0. Font codes decoded without a Unicode map land there.
 */
export function unreadableRunChars(text: string): number {
  const chars = text.match(/[\0-\x08\x0e-\x1f\x7f-\x9f-�]/g)?.length ?? 0;
  if (chars === 0) return 0;
  const visible = text.replace(/\s+/g, '').length;
  return chars > visible * MAX_UNREADABLE_SHARE ? chars : 0;
}

/** Whether a PDF dropped enough unreadable text and kept none that is readable. */
export function onlyUnreadableText(text: string, unreadableChars: number): boolean {
  return unreadableChars >= MIN_UNREADABLE_CHARS && !/\S/.test(text);
}

/** Font state shared by the content streams of one page or form. */
export interface FontState {
  readonly fonts: PdfFontMap;
  current: PdfFont | undefined;
}

export function fontStateFor(
  states: Map<number, FontState>,
  streamFonts: ReadonlyMap<number, StreamFonts>,
  objectNumber: number | undefined
): FontState | undefined {
  const owner = objectNumber === undefined ? undefined : streamFonts.get(objectNumber);
  if (!owner) return undefined;
  let state = states.get(owner.group);
  if (!state) {
    state = { fonts: owner.fonts, current: undefined };
    states.set(owner.group, state);
  }
  return state;
}

/**
 * Returns the font in effect at each offset of `content`, and leaves the font
 * the stream ends with in `state` for the page's next content stream.
 */
export function fontLookup(
  content: string,
  state: FontState | undefined
): (offset: number) => PdfFont | undefined {
  if (!state || state.fonts.size === 0) return () => undefined;
  const { switches, last } = findFontSwitches(content, state.fonts, state.current);
  state.current = last;
  return (offset) => fontAt(switches, offset);
}
