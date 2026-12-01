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

import { decodePdfName, entry, nameOf, PdfObjects } from './pdf-objects.js';
import type { ObjectHeader, PdfDecodedStream, PdfValue } from './pdf-objects.js';

export interface PdfFont {
  readonly composite: boolean;
  readonly codespace: readonly CodeRange[];
  readonly unicode: ReadonlyMap<number, string>;
}

export type PdfFontMap = ReadonlyMap<string, PdfFont>;

interface CodeRange {
  readonly length: number;
  readonly low: number;
  readonly high: number;
}

const MAX_TREE_DEPTH = 32;
const MAX_CMAP_ENTRIES = 0x40000;
const MAX_RANGE_ENTRIES = 0x10000;
const MAX_TARGET_UNITS = 256;
const MAX_GRAPHICS_STATE_DEPTH = 256;
const CODE_KEY = 0x1_0000_0000;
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
): Map<number, PdfFontMap> {
  try {
    const objects = new PdfObjects(raw, headers, streamRanges, streams);
    return new FontResolver(objects).resolve();
  } catch {
    return new Map();
  }
}

class FontResolver {
  private readonly fonts = new Map<number, PdfFont | null>();
  private readonly streamFonts = new Map<number, PdfFontMap>();
  private readonly visitedForms = new Set<number>();

  constructor(private readonly objects: PdfObjects) {}

  resolve(): Map<number, PdfFontMap> {
    for (const objectNumber of [...this.objects.objectNumbers()]) {
      const page = this.objects.get(objectNumber);
      if (nameOf(entry(page, 'Type')) !== 'Page') continue;
      const resources = this.inheritedResources(page);
      const fonts = this.fontMap(resources);
      for (const stream of this.contentStreams(entry(page, 'Contents'))) {
        if (!this.streamFonts.has(stream)) this.streamFonts.set(stream, fonts);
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
        this.streamFonts.set(ref.objectNumber, formFonts);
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
    const cmap = this.objects.streams.get(toUnicode.objectNumber);
    if (cmap === undefined) return null;
    const { codespace, unicode } = parseToUnicodeCMap(cmap);
    if (unicode.size === 0) return null;
    return { composite: nameOf(entry(value, 'Subtype')) === 'Type0', codespace, unicode };
  }
}

/** Parses the codespace ranges and `bfchar`/`bfrange` entries of a ToUnicode CMap. */
export function parseToUnicodeCMap(text: string): {
  codespace: CodeRange[];
  unicode: Map<number, string>;
} {
  const codespace: CodeRange[] = [];
  const unicode = new Map<number, string>();
  const hexRe = /<([\da-fA-F\s]*)>/g;

  for (const body of sections(text, 'begincodespacerange', 'endcodespacerange')) {
    const bounds = [...body.matchAll(hexRe)].map((match) => hexDigits(match[1]!));
    for (let i = 0; i + 1 < bounds.length; i += 2) {
      const low = bounds[i]!;
      const high = bounds[i + 1]!;
      const length = low.length / 2;
      if (length >= 1 && length <= 4 && high.length === low.length) {
        codespace.push({ length, low: Number.parseInt(low, 16), high: Number.parseInt(high, 16) });
      }
    }
  }

  const add = (code: string, target: string): void => {
    const length = code.length / 2;
    if (length < 1 || length > 4 || unicode.size >= MAX_CMAP_ENTRIES) return;
    unicode.set(codeKey(length, Number.parseInt(code, 16)), target);
  };

  for (const body of sections(text, 'beginbfchar', 'endbfchar')) {
    const pairRe = /<([\da-fA-F\s]*)>\s*<([\da-fA-F\s]*)>/g;
    for (const match of body.matchAll(pairRe)) {
      add(hexDigits(match[1]!), utf16(hexDigits(match[2]!)));
    }
  }

  for (const body of sections(text, 'beginbfrange', 'endbfrange')) {
    const rangeRe = /<([\da-fA-F\s]*)>\s*<([\da-fA-F\s]*)>\s*(?:<([\da-fA-F\s]*)>|\[([^\]]*)\])/g;
    for (const match of body.matchAll(rangeRe)) {
      const lowHex = hexDigits(match[1]!);
      const low = Number.parseInt(lowHex, 16);
      const high = Number.parseInt(hexDigits(match[2]!), 16);
      const count = Math.min(high - low + 1, MAX_RANGE_ENTRIES);
      if (!(count > 0)) continue;
      if (match[3] !== undefined) {
        const units = utf16Units(hexDigits(match[3]));
        const base = units.pop();
        if (base === undefined) continue;
        const head = String.fromCharCode(...units);
        for (let offset = 0; offset < count; offset += 1) {
          const code = (low + offset).toString(16).padStart(lowHex.length, '0');
          add(code, head + String.fromCharCode((base + offset) & 0xffff));
        }
      } else {
        const targets = [...match[4]!.matchAll(hexRe)].map((item) => utf16(hexDigits(item[1]!)));
        for (let offset = 0; offset < count && offset < targets.length; offset += 1) {
          add((low + offset).toString(16).padStart(lowHex.length, '0'), targets[offset]!);
        }
      }
    }
  }

  return { codespace, unicode };
}

function sections(text: string, begin: string, end: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(begin, from);
    if (start < 0) return out;
    const stop = text.indexOf(end, start + begin.length);
    if (stop < 0) return out;
    out.push(text.slice(start + begin.length, stop));
    from = stop + end.length;
  }
}

function hexDigits(input: string): string {
  const digits = input.replace(/\s+/g, '');
  return digits.length % 2 === 0 ? digits : `${digits}0`;
}

function utf16Units(hex: string): number[] {
  if (hex.length === 2) return [Number.parseInt(hex, 16)];
  const units: number[] = [];
  const end = Math.min(hex.length, MAX_TARGET_UNITS * 4);
  for (let i = 0; i + 4 <= end; i += 4) units.push(Number.parseInt(hex.slice(i, i + 4), 16));
  return units;
}

function utf16(hex: string): string {
  return String.fromCharCode(...utf16Units(hex));
}

function codeKey(length: number, code: number): number {
  return length * CODE_KEY + code;
}

/** Decodes the bytes of a shown string through the font's Unicode map. */
export function decodeWithFont(bytes: Uint8Array, font: PdfFont): string {
  let out = '';
  for (let i = 0; i < bytes.length;) {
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
    if (start + range.length > bytes.length) continue;
    let code = 0;
    for (let j = 0; j < range.length; j += 1) code = code * 256 + bytes[start + j]!;
    if (code >= range.low && code <= range.high) return range.length;
  }
  return font.composite ? 2 : 1;
}

export interface FontSwitch {
  readonly offset: number;
  readonly font: PdfFont | undefined;
}

/**
 * Positions in a content stream where the current font changes, through `Tf`
 * or by restoring a saved graphics state with `Q`. Strings are skipped so text
 * that looks like an operator does not count.
 */
export function findFontSwitches(content: string, fonts: PdfFontMap): FontSwitch[] {
  const switches: FontSwitch[] = [];
  const saved: (PdfFont | undefined)[] = [];
  let current: PdfFont | undefined;
  const tokenRe =
    /\((?:\\.|[^\\)])*\)|<<|<[\da-fA-F\s]*>|\/([^\s()<>[\]{}/%]+)\s+[-+]?(?:\d+\.?\d*|\.\d+)\s+Tf\b|(?<!\S)([qQ])(?!\S)/g;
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
  return switches;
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
