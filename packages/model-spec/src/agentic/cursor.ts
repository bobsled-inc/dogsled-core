import { z } from 'zod';
import { AgenticStateError } from './state-errors.js';
export const CursorValuesSchema = z
  .record(z.string().min(1).max(256), z.union([z.string().max(128), z.number().finite()]))
  .refine((values) => Object.keys(values).length <= 256);
export type AgenticCursorValues = z.infer<typeof CursorValuesSchema>;
export const AgenticCursorKeySchema = z
  .object({
    scope: z.string().min(1).max(1024),
    model: z.string().min(1).max(1024),
    target: z.string().min(1).max(1024),
  })
  .strict();
export type AgenticCursorKey = z.infer<typeof AgenticCursorKeySchema>;
/** The most keys one cursor record carries to the next run. */
export const AGENTIC_MAX_RETRY_ENTRIES = 1000;
/** The most bytes those keys take as JSON. A warehouse cursor record is read up to 256 KiB and
 * sent twice as a literal in one statement, so the list leaves room for both. */
export const AGENTIC_MAX_RETRY_BYTES = 96 * 1024;
/** One key that failed for good in the run that committed it, tried again by the next. */
export const AgenticRetryEntrySchema = z
  .object({
    key: z
      .record(
        z.string().min(1).max(256),
        z.union([z.string().max(4096), z.number().finite(), z.boolean()])
      )
      .refine((key) => Object.keys(key).length >= 1 && Object.keys(key).length <= 256),
    /** Runs in a row in which the key failed. */
    runs: z.number().int().min(1).max(10),
    step_id: z.string().min(1).max(1024),
    kind: z.string().min(1).max(64),
    code: z.string().min(1).max(256),
  })
  .strict();
export type AgenticRetryEntry = z.infer<typeof AgenticRetryEntrySchema>;
export const AgenticRetryListSchema = z
  .array(AgenticRetryEntrySchema)
  .max(AGENTIC_MAX_RETRY_ENTRIES)
  .refine(
    (list) => Buffer.byteLength(JSON.stringify(list)) <= AGENTIC_MAX_RETRY_BYTES,
    'The retry list is too large'
  );
export const CursorRecordSchema = z
  .object({
    signature: z.string().length(64),
    values: CursorValuesSchema,
    activeRun: z.string().max(1024).nullable(),
    committedRun: z.string().max(1024).nullable(),
    /** Keys the committing run left out. Absent when there are none, as older records are. */
    retry: AgenticRetryListSchema.min(1).optional(),
  })
  .strict();
export type CursorRecord = z.infer<typeof CursorRecordSchema>;
/** Carries the current owner only inside the coordinator; messages do not expose run IDs. */
export class AgenticCursorConflict extends AgenticStateError {
  constructor(readonly activeRun: string) {
    super('cursor_busy');
  }
}
/** One shared store keyed by model identity. Progress advances only after publication. */
export interface AgenticCursorStore {
  /** Compare-and-swap ownership after the coordinator durably retires the previous run.
   * Optional for older custom stores, which continue to reject takeover. */
  supersede?(
    key: AgenticCursorKey,
    signature: string,
    previousRunId: string,
    runId: string
  ): Promise<AgenticCursorValues>;
  begin(key: AgenticCursorKey, signature: string, runId: string): Promise<AgenticCursorValues>;
  /** The keys the last committed run left to retry, read for the run that owns the key. Optional:
   * without it, an incremental model stops on a row that fails for good. */
  retries?(key: AgenticCursorKey, signature: string, runId: string): Promise<AgenticRetryEntry[]>;
  /** Moves the cursor. A store with `retries` saves `retry` in the same atomic write, replacing
   * the list; an empty or omitted list clears it. */
  commit(
    key: AgenticCursorKey,
    signature: string,
    runId: string,
    values: AgenticCursorValues,
    retry?: AgenticRetryEntry[]
  ): Promise<void>;
}
export function updateCursorRecord(
  previous: CursorRecord | null,
  signature: string,
  runId: string,
  values?: AgenticCursorValues,
  previousRunId?: string,
  retry?: AgenticRetryEntry[]
): CursorRecord {
  z.string().length(64).parse(signature);
  z.string().min(1).max(1024).parse(runId);
  if (values) CursorValuesSchema.parse(values);
  if (retry !== undefined && !values) throw new AgenticStateError('conflict');
  const retried = retry?.length ? { retry: AgenticRetryListSchema.parse(retry) } : {};
  if (previousRunId !== undefined) {
    z.string().min(1).max(1024).parse(previousRunId);
    if (values || previousRunId === runId || !previous || previous.signature !== signature) {
      throw new AgenticStateError('conflict');
    }
    if (previous.activeRun === runId) return previous; // Lost takeover response.
    if (previous.activeRun !== previousRunId) throw new AgenticStateError('conflict');
    return { ...previous, activeRun: runId };
  }
  if (
    values &&
    previous?.signature === signature &&
    previous.activeRun !== runId &&
    Object.entries(values).every(
      ([key, value]) =>
        typeof previous.values[key] === typeof value && previous.values[key]! >= value
    )
  ) {
    return previous;
  }
  if (previous && previous.signature !== signature) throw new AgenticStateError('conflict');
  if (previous?.activeRun && previous.activeRun !== runId) {
    throw new AgenticCursorConflict(previous.activeRun);
  }
  if (values) {
    if (previous?.committedRun === runId && !previous.activeRun) return previous;
    if (previous?.activeRun !== runId) throw new AgenticStateError('conflict');
    const next = CursorValuesSchema.parse(values);
    for (const [key, value] of Object.entries(previous.values)) {
      if (next[key] === undefined || typeof next[key] !== typeof value || next[key]! < value) {
        throw new AgenticStateError('conflict');
      }
    }
    return { signature, values: next, activeRun: null, committedRun: runId, ...retried };
  }
  if (previous?.committedRun === runId) return previous;
  // A new owner keeps the list: it is what that run reads and then replaces.
  return {
    signature,
    values: previous?.values ?? {},
    activeRun: runId,
    committedRun: previous?.committedRun ?? null,
    ...(previous?.retry ? { retry: previous.retry } : {}),
  };
}
/** Preserve sub-millisecond precision and reject ambiguous timestamp ordering. */
export function normalizeCursor(value: unknown, type: string): string | number {
  if (
    (type === 'integer' || type === 'number') &&
    typeof value === 'number' &&
    Number.isFinite(value) &&
    (type !== 'integer' || Number.isSafeInteger(value))
  ) {
    return value;
  }
  if (
    type === 'date' &&
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    z.iso.date().safeParse(value).success
  ) {
    return value;
  }
  if (type === 'timestamp' && typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
    if (match && z.iso.datetime().safeParse(value).success) {
      return `${match[1]}.${(match[2] ?? '').padEnd(9, '0')}Z`;
    }
  }
  throw new Error('Incremental cursor must be a non-null number, date, or UTC timestamp');
}
