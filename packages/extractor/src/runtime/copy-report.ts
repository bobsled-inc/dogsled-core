import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import type { ListedFile } from '../framework/core/index.js';

/** Lines a copy report holds at most. A run that copies more files leaves the rest out. */
export const COPY_REPORT_MAX_ENTRIES = 10_000;

/**
 * How a copied file was checked: `checksum` against a checksum the source stores for it, `md5`
 * against an S3 ETag that is the MD5 of the content, `size` against the listed size only, and
 * `none` when the listing gave neither.
 */
export type CopyCheck = 'checksum' | 'md5' | 'size' | 'none';

export type CopyStatus = 'copied' | 'skipped_changed_at_source';

/** One line of a copy report. It names no bucket, host, credential or signed URL. */
export interface CopyReportEntry {
  /** The file's key in the source, with no bucket, scheme or host. */
  source_key: string;
  /** The key under the resource's folder at the destination. */
  relative_key: string;
  /** Bytes copied, or the listed size of a skipped file. */
  size: number | null;
  /** `etag:<etag>` on S3, `generation:<n>` on GCS, else `size:<bytes>,modified:<time>`. */
  source_version: string | null;
  check: CopyCheck | null;
  /** `<algorithm>:<base64>`, or null when the source gives none. */
  source_checksum: string | null;
  /**
   * `<algorithm>:<base64>` as the destination computed it when it stored the file. The extractor
   * cannot see the destination, so it writes null and `dogsled pipeline` fills it in.
   */
  destination_checksum: string | null;
  status: CopyStatus;
  reason: string | null;
}

/** Where the report of a copy Resource goes: `<state_dir>/copy-reports/<integration>/<resource>.ndjson`. */
export function copyReportPath(
  stateDir: string,
  integrationName: string,
  resourceName: string
): string {
  // Spec names are lowercase snake_case already; anything else is made safe for a file name.
  const segment = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, '_') || '_';
  return path.join(
    stateDir,
    'copy-reports',
    segment(integrationName),
    `${segment(resourceName)}.ndjson`
  );
}

/** The listed version a copy pinned, in a form that is the same for the same version. */
export function sourceVersion(sourceType: string, file: ListedFile): string | null {
  if (sourceType === 'gcs') return file.generation ? `generation:${file.generation}` : null;
  const etag = file.etagAsListed ?? file.etag;
  if (sourceType === 's3') return etag ? `etag:${etag}` : null;
  const modified =
    file.last_modified instanceof Date ? file.last_modified.toISOString() : file.last_modified;
  if (file.size === undefined && modified === undefined) return null;
  return `size:${file.size ?? ''},modified:${modified ?? ''}`;
}

/**
 * Writes the report, sorted by source key, at most `COPY_REPORT_MAX_ENTRIES` lines. It replaces
 * the file in one rename, so a reader never sees half of it.
 */
export async function writeCopyReport(
  file: string,
  entries: CopyReportEntry[]
): Promise<{ written: number; omitted: number }> {
  const sorted = [...entries].sort((a, b) =>
    a.source_key < b.source_key ? -1 : a.source_key > b.source_key ? 1 : 0
  );
  const kept = sorted.slice(0, COPY_REPORT_MAX_ENTRIES);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, kept.map((entry) => `${JSON.stringify(entry)}\n`).join(''), {
      mode: 0o600,
    });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  return { written: kept.length, omitted: sorted.length - kept.length };
}

/** Removes an earlier run's report, so a run that fails leaves none behind. */
export async function removeCopyReport(file: string): Promise<void> {
  await rm(file, { force: true });
}
