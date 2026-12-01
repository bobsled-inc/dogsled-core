/**
 * Zod schema for extractor state file.
 *
 * Persists incremental cursors for resume-from-checkpoint.
 */

import { z } from 'zod';

import { CursorTypeSchema } from '../framework/core/index.js';

/** File tokens: 11 base64url characters each, sorted, with no separator. */
const FileTokensSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]*$/, 'file tokens must be base64url characters')
  .refine((value) => value.length % 11 === 0, 'file tokens must be 11 characters each');

const StreamStateSchema = z
  .object({
    cursor_field: z.string().optional(),
    cursor_type: CursorTypeSchema.optional(),
    cursor_value: z.string().optional(),
    last_run_at: z.string(),
    record_count: z.number(),
    // File Resources. `file_state: 2` makes an older Dogsled refuse the state instead of reading
    // every file again. `scope` is where the files come from, and `path` the `source.path` the
    // state was written for. Every listed file before `settled` (a time and a key) was read or
    // waits in `retry`; `settled_count` is how many were listed before it. `seen` holds a token
    // for each read file after `settled`, or for each read file still listed where there is none.
    file_state: z.literal(2).optional(),
    scope: z.string().optional(),
    path: z.string().optional(),
    settled: z
      .tuple([
        z
          .string()
          .refine((time) => !Number.isNaN(Date.parse(time)), 'settled must start with a time'),
        z.string(),
      ])
      .optional(),
    settled_count: z.number().int().nonnegative().optional(),
    seen: FileTokensSchema.optional(),
    retry: FileTokensSchema.optional(),
    // File state written before `file_state: 2`. The next run reads it once and saves version 2.
    // Copy Resources on S3 and GCS kept the newest `last_modified` copied and the files copied
    // within the lookback window (key to version); other file Resources kept one entry per file.
    watermark: z.string().optional(),
    recent: z.record(z.string(), z.string()).optional(),
    files: z
      .record(
        z.string(),
        z
          .object({
            last_modified: z.string().optional(),
            etag: z.string().optional(),
            size: z.number().optional(),
            document_version_id: z.string().optional(),
          })
          .strict()
      )
      .optional(),
  })
  .strict();

export const ExtractorStateSchema = z
  .object({
    streams: z.record(z.string(), StreamStateSchema),
  })
  .strict();
