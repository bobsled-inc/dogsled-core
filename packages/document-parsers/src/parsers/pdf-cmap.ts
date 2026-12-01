/**
 * ToUnicode CMap parsing: codespace ranges and `bfchar`/`bfrange` entries,
 * keyed by code length and code. Every entry read, valid or not, is charged
 * to the document's work budget.
 */

import { PDF_FONT_WORK_LIMITS } from './pdf-objects.js';
import type { PdfFontWork } from './pdf-objects.js';

export interface CodeRange {
  readonly low: readonly number[];
  readonly high: readonly number[];
}

export interface ToUnicodeCMap {
  readonly codespace: CodeRange[];
  readonly unicode: Map<number, string>;
}

const MAX_CODESPACE_RANGES = 16;
const MAX_RANGE_ENTRIES = 0x10000;
const MAX_TARGET_UNITS = 256;
const CODE_KEY = 0x1_0000_0000;

export function parseToUnicodeCMap(text: string, work: PdfFontWork): ToUnicodeCMap {
  const codespace: CodeRange[] = [];
  const unicode = new Map<number, string>();
  const hexRe = /<([\da-fA-F\s]*)>/g;
  const spend = (): boolean => {
    if (work.cmapEntries >= PDF_FONT_WORK_LIMITS.maxCMapEntries) return false;
    work.cmapEntries += 1;
    return true;
  };

  for (const body of sections(text, 'begincodespacerange', 'endcodespacerange')) {
    const bounds = [...body.matchAll(hexRe)].map((match) => hexDigits(match[1]!));
    for (let i = 0; i + 1 < bounds.length; i += 2) {
      if (codespace.length >= MAX_CODESPACE_RANGES || !spend()) break;
      const low = bounds[i]!;
      const high = bounds[i + 1]!;
      if (validCodeHex(low) && high.length === low.length) {
        codespace.push({ low: hexBytes(low), high: hexBytes(high) });
      }
    }
  }

  const add = (code: string, target: string): boolean => {
    if (!spend()) return false;
    if (validCodeHex(code)) {
      unicode.set(codeKey(code.length / 2, Number.parseInt(code, 16)), target);
    }
    return true;
  };

  for (const body of sections(text, 'beginbfchar', 'endbfchar')) {
    const pairRe = /<([\da-fA-F\s]*)>\s*<([\da-fA-F\s]*)>/g;
    for (const match of body.matchAll(pairRe)) {
      if (!add(hexDigits(match[1]!), utf16(hexDigits(match[2]!)))) break;
    }
  }

  for (const body of sections(text, 'beginbfrange', 'endbfrange')) {
    const rangeRe =
      /<([\da-fA-F\s]*)>\s*<([\da-fA-F\s]*)>\s*(?:<([\da-fA-F\s]*)>|\[((?:\s*<[\da-fA-F\s]*>)*)\s*\])/g;
    for (const match of body.matchAll(rangeRe)) {
      const lowHex = hexDigits(match[1]!);
      const highHex = hexDigits(match[2]!);
      if (!validCodeHex(lowHex) || highHex.length !== lowHex.length) {
        if (!spend()) break;
        continue;
      }
      const low = Number.parseInt(lowHex, 16);
      const count = Math.min(Number.parseInt(highHex, 16) - low + 1, MAX_RANGE_ENTRIES);
      const codeAt = (offset: number): string =>
        (low + offset).toString(16).padStart(lowHex.length, '0');
      let open = true;
      if (match[3] !== undefined) {
        const units = utf16Units(hexDigits(match[3]));
        const base = units.pop() ?? 0;
        const head = String.fromCharCode(...units);
        for (let offset = 0; offset < count && open; offset += 1) {
          open = add(codeAt(offset), head + String.fromCharCode((base + offset) & 0xffff));
        }
      } else {
        const targets = [...match[4]!.matchAll(hexRe)].map((item) => utf16(hexDigits(item[1]!)));
        for (let offset = 0; offset < count && offset < targets.length && open; offset += 1) {
          open = add(codeAt(offset), targets[offset]!);
        }
      }
      if (!open || !spend()) break;
    }
  }

  return { codespace, unicode };
}

function validCodeHex(hex: string): boolean {
  return hex.length >= 2 && hex.length <= 8;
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

function hexBytes(hex: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < hex.length; i += 2) bytes.push(Number.parseInt(hex.slice(i, i + 2), 16));
  return bytes;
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

export function codeKey(length: number, code: number): number {
  return length * CODE_KEY + code;
}
