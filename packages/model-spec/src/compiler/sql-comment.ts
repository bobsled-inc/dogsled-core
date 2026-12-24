/**
 * Make a value safe to place inside a `-- ...` SQL line comment.
 *
 * Core writes model names, descriptions and values from supplied run state
 * into diagnostic comments that travel with executed SQL. A line break in such
 * a value ends the comment, and the rest of the value would run as SQL. This
 * replaces every control character (CR, LF, tab, NUL, NEL and the rest of
 * Unicode category Cc), the Unicode line and paragraph separators, and the
 * block-comment markers `/*` and `*\/` with a single space, so the value stays
 * one line of comment text in every dialect.
 */
export function sqlCommentText(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\/\*|\*\//g, ' ');
}
