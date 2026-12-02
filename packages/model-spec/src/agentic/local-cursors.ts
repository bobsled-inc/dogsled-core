import { loadState, updateLocalState } from '../compiler/state.js';
import { z } from 'zod';
import { digestAgenticState } from './state.js';
import { AgenticCursorKeySchema, CursorRecordSchema, updateCursorRecord } from './cursor.js';
import type {
  AgenticRetryEntry,
  AgenticCursorStore,
  AgenticCursorKey,
  AgenticCursorValues,
  CursorRecord,
} from './cursor.js';
const Index = z
  .record(z.string().regex(/^[a-f0-9]{64}$/), CursorRecordSchema)
  .refine((value) => Object.keys(value).length <= 10000);
/** The progress saved for a key in the file store, if any. */
export function readLocalAgenticCursor(
  project: string,
  key: AgenticCursorKey
): CursorRecord | null {
  const index = Index.parse(loadState(project).agentic_cursors ?? {});
  return index[digestAgenticState(AgenticCursorKeySchema.parse(key))] ?? null;
}
/** Shared local state is the local equivalent of the warehouse cursor table. */
export function createLocalAgenticCursorStore(project: string): AgenticCursorStore {
  const mutate = (
    key: AgenticCursorKey,
    signature: string,
    runId: string,
    values?: AgenticCursorValues,
    previousRunId?: string,
    retry?: AgenticRetryEntry[]
  ) => {
    let result!: CursorRecord;
    updateLocalState(project, (state) => {
      const index = Index.parse(state.agentic_cursors ?? {});
      const hash = digestAgenticState(AgenticCursorKeySchema.parse(key));
      const record = updateCursorRecord(
        index[hash] ?? null,
        signature,
        runId,
        values,
        previousRunId,
        retry
      );
      result = record;
      return { ...state, agentic_cursors: Index.parse({ ...index, [hash]: record }) };
    });
    return result;
  };
  return {
    supersede: async (key, signature, previousRunId, runId) =>
      mutate(key, signature, runId, undefined, previousRunId).values,
    async begin(key, signature, runId) {
      return mutate(key, signature, runId).values;
    },
    // Reserving again for the owner changes nothing and returns the list that it holds.
    async retries(key, signature, runId) {
      return mutate(key, signature, runId).retry ?? [];
    },
    async commit(key, signature, runId, values, retry) {
      mutate(key, signature, runId, values, undefined, retry ?? []);
    },
  };
}
