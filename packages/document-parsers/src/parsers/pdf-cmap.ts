/**
 * ToUnicode CMap parsing: codespace ranges and `bfchar`/`bfrange` entries,
 * keyed by code length and code.
 */

export interface CodeRange {
  readonly low: readonly number[];
  readonly high: readonly number[];
}

export interface ToUnicodeCMap {
  readonly codespace: CodeRange[];
  readonly unicode: Map<number, string>;
}

export const MAX_CMAP_ENTRIES = 0x40000;
const MAX_RANGE_ENTRIES = 0x10000;
const MAX_TARGET_UNITS = 256;
const CODE_KEY = 0x1_0000_0000;

/**
 * Parses the codespace ranges and `bfchar`/`bfrange` entries of a ToUnicode
 * CMap. `budget` caps the entries read across all CMaps of a document.
 */
export function parseToUnicodeCMap(text: string, budget: { entries: number }): ToUnicodeCMap {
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
        codespace.push({ low: hexBytes(low), high: hexBytes(high) });
      }
    }
  }

  const add = (code: string, target: string): boolean => {
    const length = code.length / 2;
    if (budget.entries <= 0) return false;
    if (length < 1 || length > 4) return true;
    budget.entries -= 1;
    unicode.set(codeKey(length, Number.parseInt(code, 16)), target);
    return true;
  };

  for (const body of sections(text, 'beginbfchar', 'endbfchar')) {
    const pairRe = /<([\da-fA-F\s]*)>\s*<([\da-fA-F\s]*)>/g;
    for (const match of body.matchAll(pairRe)) {
      if (!add(hexDigits(match[1]!), utf16(hexDigits(match[2]!)))) break;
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
          if (!add(code, head + String.fromCharCode((base + offset) & 0xffff))) break;
        }
      } else {
        const targets = [...match[4]!.matchAll(hexRe)].map((item) => utf16(hexDigits(item[1]!)));
        for (let offset = 0; offset < count && offset < targets.length; offset += 1) {
          const code = (low + offset).toString(16).padStart(lowHex.length, '0');
          if (!add(code, targets[offset]!)) break;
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
