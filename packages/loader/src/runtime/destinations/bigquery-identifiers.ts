import { assertBacktickIdentifier } from '@bobsled-inc/protocol';
/** BigQuery uses backticks for identifier quoting. Backticks cannot be escaped. */
export function quoteBqIdentifier(identifier: string): string {
  if (identifier.includes('`')) {
    throw new Error(`Invalid BigQuery identifier "${identifier}": backticks are not allowed`);
  }
  assertBacktickIdentifier(identifier, 'BigQuery identifier');
  return `\`${identifier}\``;
}

const LABEL_VALUE_MAX_LENGTH = 63;

/**
 * A job label value. BigQuery takes lowercase letters, digits, `_` and `-`, up to 63 characters,
 * and rejects the whole job for anything else, so a table named `Orders`, or one with a long name,
 * could never run a script. The label only tells streams apart in job lists.
 */
export function bigQueryLabelValue(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .slice(0, LABEL_VALUE_MAX_LENGTH);
}
