/** Which incremental keys can be carried to the next run, and how a key is identified. */
import type { JsonValue } from '@bobsled-inc/protocol';
import { digestAgenticState } from './state.js';

/** A key's identity: its values in materialization-key order. */
export function agenticRetryKeyId(row: Record<string, JsonValue>, keys: readonly string[]): string {
  return digestAgenticState(keys.map((name) => row[name] ?? null));
}

/** Key column types whose values match the source exactly as SQL literals. Timestamps lose
 * sub-millisecond precision and time zones on the way through drivers, and decimals lose
 * digits as JavaScript numbers, so keys of those types are not carried. */
export const AGENTIC_CARRIED_KEY_TYPES: readonly string[] = [
  'string',
  'integer',
  'boolean',
  'date',
];

/** The materialization keys of a model that cannot be carried, by name. A host can narrow the
 * types it matches exactly, for example for a driver that shifts dates by the local zone. */
export function agenticUncarriedKeyColumns(
  keys: readonly string[],
  columns: readonly { name: string; type: string }[],
  types: readonly string[] = AGENTIC_CARRIED_KEY_TYPES
): string[] {
  return keys.filter((name) => {
    const column = columns.find((item) => item.name === name);
    return (
      !column || !types.includes(column.type) || !AGENTIC_CARRIED_KEY_TYPES.includes(column.type)
    );
  });
}
