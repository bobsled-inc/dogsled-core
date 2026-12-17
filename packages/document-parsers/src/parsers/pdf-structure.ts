import { NORMALIZE_STEPS } from './xml.js';

/**
 * The page boundaries and bookmark outline a PDF parse reports next to its
 * text, with the limits on both. The child or worker builds them under these
 * caps and the parent checks them again: nothing here is trusted from either.
 */

/** One bookmark: its title, the 1-based page it opens and its depth (0 for the top level). */
export interface PdfOutlineEntry {
  readonly title: string;
  readonly page: number;
  readonly depth: number;
}

/** Bookmark nodes visited, whether or not they resolve to a page. */
export const MAX_OUTLINE_NODES = 2_000;
/** Levels walked: depths 0 to 7. */
export const MAX_OUTLINE_DEPTH = 8;
/** Entries returned. */
export const MAX_OUTLINE_ENTRIES = 500;
/** Longest title, in UTF-16 units. */
export const MAX_OUTLINE_TITLE_CHARS = 200;
/** Most UTF-8 bytes of one title: three for each of its UTF-16 units. */
export const MAX_OUTLINE_TITLE_BYTES = MAX_OUTLINE_TITLE_CHARS * 3;

/** A surrogate with no partner: what `toWellFormed()` replaces. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const SPACE_LIKE = /[\t\n\v\f\r\u2028\u2029]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * A bookmark title as data: line breaks and tabs become spaces, other control
 * characters go, runs of spaces collapse, the result is trimmed and capped at
 * 200 UTF-16 units without cutting a surrogate pair. Empty when nothing is left.
 */
export function cleanOutlineTitle(raw: string): string {
  let title = raw
    .replace(LONE_SURROGATE, '\ufffd')
    .replace(SPACE_LIKE, ' ')
    .replace(CONTROLS, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (title.length > MAX_OUTLINE_TITLE_CHARS) {
    let end = MAX_OUTLINE_TITLE_CHARS;
    const last = title.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    title = title.slice(0, end).trimEnd();
  }
  return title;
}

/** Whether `title` is what `cleanOutlineTitle` could have returned for a title that was kept. */
function isCleanTitle(title: string): boolean {
  return (
    title.length > 0 &&
    title.length <= MAX_OUTLINE_TITLE_CHARS &&
    !CONTROL.test(title) &&
    title === title.trim() &&
    !/[\u2028\u2029]/.test(title)
  );
}

/**
 * Whether `offsets` can be the start of each page in a text of `textLength`
 * units: one per page, none past the end of the text, never decreasing.
 */
export function validPageOffsets(
  offsets: unknown,
  pageCount: number,
  textLength: number
): offsets is readonly number[] {
  if (!Array.isArray(offsets) || offsets.length !== pageCount) return false;
  let previous = 0;
  for (const offset of offsets as unknown[]) {
    if (
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < previous ||
      offset > textLength
    ) {
      return false;
    }
    previous = offset;
  }
  return true;
}

/** Whether `outline` holds at most 500 clean entries, each on a page of the document. */
export function validOutline(
  outline: unknown,
  pageCount: number
): outline is readonly PdfOutlineEntry[] {
  if (!Array.isArray(outline) || outline.length > MAX_OUTLINE_ENTRIES) return false;
  for (const entry of outline as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return false;
    const { title, page, depth } = entry as Record<string, unknown>;
    if (
      typeof title !== 'string' ||
      !isCleanTitle(title) ||
      typeof page !== 'number' ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > pageCount ||
      typeof depth !== 'number' ||
      !Number.isSafeInteger(depth) ||
      depth < 0 ||
      depth >= MAX_OUTLINE_DEPTH
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Normalizes extracted text exactly as `normalizeExtractedText` does and
 * moves each of `offsets` (ascending, within `text`) to the same place in the
 * result. An offset inside a run that a step shortens lands inside what
 * replaced it, so the offsets stay in order.
 */
export function normalizeWithOffsets(
  text: string,
  offsets: readonly number[]
): { readonly text: string; readonly offsets: number[] } {
  let current = text;
  let positions = [...offsets];
  for (const [pattern, replacement] of NORMALIZE_STEPS) {
    const moved = new Array<number>(positions.length);
    let out = '';
    let last = 0;
    let next = 0;
    const place = (limit: number, shift: (position: number) => number): void => {
      while (next < positions.length && positions[next]! <= limit) {
        moved[next] = shift(positions[next]!);
        next += 1;
      }
    };
    for (const match of current.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      place(start, (position) => out.length + (position - last));
      out += current.slice(last, start);
      const before = out.length;
      place(end - 1, (position) => before + Math.min(position - start, replacement.length));
      out += replacement;
      last = end;
    }
    place(Number.POSITIVE_INFINITY, (position) => out.length + (position - last));
    out += current.slice(last);
    current = out;
    positions = moved;
  }
  const lead = current.length - current.trimStart().length;
  const trimmed = current.trim();
  return {
    text: trimmed,
    offsets: positions.map((position) => Math.min(Math.max(position - lead, 0), trimmed.length)),
  };
}
