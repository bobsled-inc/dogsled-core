import type { SchemaColumn } from '@bobsled-inc/protocol';

/**
 * The most characters of a comment kept in memory. A label is far shorter, so a longer
 * comment is someone else's text either way.
 */
export const MAX_COMMENT_CHARACTERS = 512;

/**
 * The characters of a blank comment, which holds nothing to keep. The same in the label
 * write's SQL and in TypeScript: ASCII whitespace only.
 */
export const BLANK_CHARACTERS = ' \\t\\n\\r\\f\\v';
const BLANK = new RegExp(`^[${BLANK_CHARACTERS}]*$`);
const NOT_BLANK = new RegExp(`[^${BLANK_CHARACTERS}]`);

/** Whether a comment holds text: an empty or blank comment holds nothing to keep. */
export function hasText(comment: string | null): boolean {
  return comment !== null && !BLANK.test(comment);
}

/**
 * At most `MAX_COMMENT_CHARACTERS + 1` characters of a comment, which keep what matters: the
 * whole of a comment short enough to be a label, and whether a longer one holds text. A long
 * comment that starts with blanks keeps one blank and then the text after them, so its start
 * is no label either.
 */
export function boundComment(comment: string): string {
  if (comment.length <= MAX_COMMENT_CHARACTERS + 1) return comment;
  const start = comment.search(NOT_BLANK);
  return start <= 0
    ? comment.slice(0, MAX_COMMENT_CHARACTERS + 1)
    : ` ${comment.slice(start, start + MAX_COMMENT_CHARACTERS)}`;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Labels that a BigQuery load job keeps on the schema it writes, so a full refresh keeps them. */
const loadDescriptions = new WeakMap<SchemaColumn, string>();

/** The description a BigQuery load job writes for a SCHEMA column, when it has a label. */
export function loadDescriptionOf(column: SchemaColumn): string | undefined {
  return loadDescriptions.get(column);
}

export function storeLoadDescription(column: SchemaColumn, description: string): void {
  loadDescriptions.set(column, description);
}

export function lowerKeys(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name.toLowerCase(), value])
  );
}

export function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && 'value' in value) {
    return String((value as { value: unknown }).value);
  }
  return String(value);
}
