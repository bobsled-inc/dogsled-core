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

import { codeKey, MAX_CMAP_ENTRIES, parseToUnicodeCMap } from './pdf-cmap.js';
import type { CodeRange, ToUnicodeCMap } from './pdf-cmap.js';
import { decodePdfName, entry, nameOf, PdfObjects } from './pdf-objects.js';
import type { ObjectHeader, PdfDecodedStream, PdfValue } from './pdf-objects.js';

export interface PdfFont {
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
const MAX_GRAPHICS_STATE_DEPTH = 256;
const MAX_UNREADABLE_SHARE = 0.5;
const MIN_UNREADABLE_CHARS = 20;

/**
 * Fonts per content stream object number. Returns an empty map when the
 * document structure cannot be read, so extraction keeps its plain decoding.
 */
export function resolveContentStreamFonts(
  raw: string,
  headers: readonly ObjectHeader[],
  streamRanges: readonly (readonly [number, number])[],
  streams: readonly PdfDecodedStream[]
): Map<number, StreamFonts> {
  try {
    const objects = new PdfObjects(raw, headers, streamRanges, streams);
    return new FontResolver(objects).resolve();
  } catch {
    return new Map();
  }
}

class FontResolver {
  private readonly fonts = new Map<number, PdfFont | null>();
  private readonly cmaps = new Map<number, ToUnicodeCMap | null>();
  private readonly cmapBudget = { entries: MAX_CMAP_ENTRIES };
  private readonly streamFonts = new Map<number, StreamFonts>();
  private readonly visitedForms = new Set<number>();

  constructor(private readonly objects: PdfObjects) {}

  resolve(): Map<number, StreamFonts> {
    for (const objectNumber of [...this.objects.objectNumbers()]) {
      const page = this.objects.get(objectNumber);
      if (nameOf(entry(page, 'Type')) !== 'Page') continue;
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

  private inheritedResources(page: PdfValue): PdfValue | undefined {
    let node: PdfValue | undefined = page;
    for (let depth = 0; node?.kind === 'dict' && depth < MAX_TREE_DEPTH; depth += 1) {
      const resources = entry(node, 'Resources');
      if (resources) return this.objects.resolve(resources);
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

  private visitForms(resources: PdfValue | undefined, fonts: PdfFontMap, depth: number): void {
    if (depth >= MAX_TREE_DEPTH) return;
    const xobjects = this.objects.resolve(entry(resources, 'XObject'));
    if (xobjects?.kind !== 'dict') return;
    for (const ref of xobjects.entries.values()) {
      if (ref.kind !== 'ref' || this.visitedForms.has(ref.objectNumber)) continue;
      const form = this.objects.get(ref.objectNumber);
      if (nameOf(entry(form, 'Subtype')) !== 'Form') continue;
      this.visitedForms.add(ref.objectNumber);
      const own = this.objects.resolve(entry(form, 'Resources'));
      const formFonts = own ? this.fontMap(own) : fonts;
      if (!this.streamFonts.has(ref.objectNumber)) {
        this.streamFonts.set(ref.objectNumber, { fonts: formFonts, group: ref.objectNumber });
      }
      this.visitForms(own ?? resources, formFonts, depth + 1);
    }
  }

  private fontMap(resources: PdfValue | undefined): PdfFontMap {
    const map = new Map<string, PdfFont>();
    const fontDict = this.objects.resolve(entry(resources, 'Font'));
    if (fontDict?.kind !== 'dict') return map;
    for (const [name, value] of fontDict.entries) {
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
    const parsed = text === undefined ? null : parseToUnicodeCMap(text, this.cmapBudget);
    const cmap = parsed && parsed.unicode.size > 0 ? parsed : null;
    this.cmaps.set(objectNumber, cmap);
    return cmap;
  }
}

/** Decodes the bytes of a shown string through the font's Unicode map, up to `maxChars`. */
export function decodeWithFont(bytes: Uint8Array, font: PdfFont, maxChars: number): string {
  let out = '';
  for (let i = 0; i < bytes.length && out.length <= maxChars;) {
    const length = Math.min(codeLength(bytes, i, font), bytes.length - i);
    let code = 0;
    for (let j = 0; j < length; j += 1) code = code * 256 + bytes[i + j]!;
    const mapped = font.unicode.get(codeKey(length, code));
    if (mapped !== undefined) out += mapped;
    else if (!font.composite && length === 1) out += String.fromCharCode(code);
    i += length;
  }
  return out;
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
  return font.composite ? 2 : 1;
}

export interface FontSwitch {
  readonly offset: number;
  readonly font: PdfFont | undefined;
}

/**
 * Positions in a content stream where the current font changes, through `Tf`
 * or by restoring a saved graphics state with `Q`, starting from `initial`
 * (the font a previous content stream of the same page ended with). Strings
 * are skipped so text that looks like an operator does not count.
 */
export function findFontSwitches(
  content: string,
  fonts: PdfFontMap,
  initial: PdfFont | undefined
): { switches: FontSwitch[]; last: PdfFont | undefined } {
  const switches: FontSwitch[] = [{ offset: -1, font: initial }];
  const saved: (PdfFont | undefined)[] = [];
  let current = initial;
  const tokenRe =
    /\((?:\\.|[^\\)])*\)|<<|<[\da-fA-F\s]*>|\/([^\s()<>[\]{}/%]+)\s+[-+]?(?:\d{1,32}(?:\.\d{0,32})?|\.\d{1,32})\s+Tf\b|(?<!\S)([qQ])(?!\S)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(content)) !== null) {
    if (match[1] !== undefined) {
      current = fonts.get(decodePdfName(match[1]));
    } else if (match[2] === 'q') {
      if (saved.length < MAX_GRAPHICS_STATE_DEPTH) saved.push(current);
      continue;
    } else if (match[2] === 'Q') {
      if (saved.length === 0) continue;
      current = saved.pop();
    } else {
      continue;
    }
    switches.push({ offset: match.index, font: current });
  }
  return { switches, last: current };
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
 * Counts characters that cannot be text: controls, private-use codes and the
 * replacement character. Font codes decoded without a Unicode map land there.
 * Returns the counts only when such characters are most of the text.
 */
export function mostlyUnreadable(text: string): { chars: number; visible: number } | undefined {
  const visible = text.replace(/\s+/g, '').length;
  const chars = text.match(/[\0-\x08\x0e-\x1f\x7f-\x9f\ue000-\uf8ff\ufffd]/g)?.length ?? 0;
  return chars >= MIN_UNREADABLE_CHARS && chars > visible * MAX_UNREADABLE_SHARE
    ? { chars, visible }
    : undefined;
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
