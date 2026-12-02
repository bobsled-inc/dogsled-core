/**
 * Staged mode: a load writes only to staging, and a later publish step makes it visible.
 * Converted files wait in a private local folder; appended and fully refreshed rows wait in a
 * staging table per stream and attempt. The manifest in the folder lists what waits, so that
 * `load publish` and `load discard` can finish the work in another process.
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { CommandError } from '@bobsled-inc/protocol';
import { z } from 'zod';

import { RESERVED_TABLE_PREFIX } from '../identifiers.js';

/** The destinations staged mode supports. Every other destination refuses `--staged-dir`. */
export const STAGED_FILE_DESTINATIONS = ['local', 'gcs', 's3'] as const;
export const STAGED_DATABASE_DESTINATIONS = [
  'postgres',
  'bigquery',
  'snowflake',
  'databricks',
  'clickhouse',
] as const;
export const STAGED_DESTINATIONS = [
  ...STAGED_FILE_DESTINATIONS,
  ...STAGED_DATABASE_DESTINATIONS,
] as const;
export type StagedDestination = (typeof STAGED_DESTINATIONS)[number];

export function isStagedDestination(dest: string): dest is StagedDestination {
  return (STAGED_DESTINATIONS as readonly string[]).includes(dest);
}

export function assertStagedDestination(dest: string): void {
  if (!isStagedDestination(dest)) {
    throw new CommandError(
      `Staged mode does not support ${dest}. It supports ${STAGED_DESTINATIONS.join(', ')}.`,
      2
    );
  }
}

/** Free disk that staged files, warehouse buffers and a capture leave alone by default: 8 GiB. */
export const DEFAULT_STAGED_DISK_RESERVE_BYTES = 8 * 1024 ** 3;

export interface StagedRunOptions {
  /** Private folder for this destination's manifest and staged files. */
  dir: string;
  /** The attempt label, combined with a unique run value when naming staging tables. */
  attempt: string;
  /** Deadline used to estimate whether publish fits. */
  deadlineAt?: Date;
  /** Free disk that staged files must leave. */
  diskReserveBytes: number;
}

const STAGED_FILE_NAME = /^[A-Za-z0-9._-]{1,200}$/;

const StagedFileSchema = z
  .object({
    stream: z.string().min(1),
    /** File name inside the folder's `files` folder. */
    file: z.string().regex(STAGED_FILE_NAME),
    destinationPath: z.string().min(1),
    bytes: z.number().int().nonnegative(),
  })
  .strict();

const StagedTableSchema = z
  .object({
    /** The protocol stream, for messages. */
    stream: z.string().min(1),
    schema: z.string().min(1),
    table: z.string().min(1),
    stagingSchema: z.string().min(1),
    staging: z.string().min(1),
    strategy: z.enum(['append', 'full_refresh']),
    /** False when the stream staged no rows but still needs its REPLACE deletes. */
    created: z.boolean(),
    rows: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    /** Old rows to delete at publish, for REPLACE messages. */
    replace: z
      .object({ key: z.string().min(1), values: z.array(z.string()) })
      .strict()
      .optional(),
    ownershipMarker: z.string().min(1).max(256).optional(),
    /** Publish replaces the target, whose schema drifted, with the staged rows. */
    replaceTarget: z
      .object({ clusterBy: z.array(z.string().min(1)) })
      .strict()
      .optional(),
  })
  .strict();

const StagedManifestSchema = z
  .object({
    version: z.literal(1),
    attempt: z.string().min(1),
    dest: z.string().min(1),
    /** False while the load still runs; a crashed load leaves it false. */
    complete: z.boolean(),
    files: z.array(StagedFileSchema),
    tables: z.array(StagedTableSchema),
  })
  .strict();

export type StagedFile = z.infer<typeof StagedFileSchema>;
export type StagedTable = z.infer<typeof StagedTableSchema>;
export type StagedManifest = z.infer<typeof StagedManifestSchema>;

export const STAGED_MANIFEST_FILE = 'manifest.json';
export const STAGED_FILES_FOLDER = 'files';

/**
 * Claim a private, empty directory for a fresh staged load. Publish and discard
 * consume its manifest. Creating the files directory exclusively prevents two loads
 * from both claiming the same empty directory.
 */
export async function openStagedFolder(dir: string): Promise<string> {
  const resolved = path.resolve(dir);
  await fs.mkdir(resolved, { recursive: true, mode: 0o700 });
  await assertPrivateFolder(resolved);
  const alreadyUsed = () =>
    new CommandError('A staged load requires a new or empty --staged-dir.', 2);
  if ((await fs.readdir(resolved)).length > 0) throw alreadyUsed();
  try {
    await fs.mkdir(path.join(resolved, STAGED_FILES_FOLDER), { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw alreadyUsed();
    throw error;
  }
  return resolved;
}

export async function assertPrivateFolder(folder: string): Promise<void> {
  const stats = await fs.lstat(folder).catch(() => undefined);
  const uid = process.getuid?.();
  const isPrivate =
    stats !== undefined &&
    stats.isDirectory() &&
    (uid === undefined || (stats.uid === uid && (stats.mode & 0o077) === 0));
  if (!isPrivate) {
    throw new CommandError('The staged folder must be a folder that only this user can open.', 2);
  }
}

export function stagedFilePath(dir: string, file: string): string {
  if (!STAGED_FILE_NAME.test(file) || file === '.' || file === '..') {
    throw new CommandError('The staged manifest names a file outside its folder.', 2);
  }
  return path.join(dir, STAGED_FILES_FOLDER, file);
}

export async function writeStagedManifest(dir: string, manifest: StagedManifest): Promise<void> {
  const target = path.join(dir, STAGED_MANIFEST_FILE);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  await fs.rename(temporary, target);
}

/**
 * Read the manifest of a staged load, or undefined when the load never wrote one, for example
 * because it stopped before it opened its folder.
 */
export async function readStagedManifest(dir: string): Promise<StagedManifest | undefined> {
  const folder = path.resolve(dir);
  if ((await fs.lstat(folder).catch(() => undefined)) === undefined) return undefined;
  await assertPrivateFolder(folder);
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, STAGED_MANIFEST_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return StagedManifestSchema.parse(JSON.parse(text));
  } catch {
    throw new CommandError('The staged manifest cannot be read.', 2);
  }
}

/** Staging tables of staged mode: `_dogsled_stg_<yyyymmdd>_<12 hex>_<table>`. */
const STAGING_TABLE_NAME = /^_dogsled_stg_(\d{4})(\d{2})(\d{2})_[0-9a-f]{12}_/i;

/**
 * The staging table of one target table in one attempt. The date lets a later load drop a
 * leftover without a creation time, and the attempt hash keeps two attempts apart. A name over
 * the warehouse's limit keeps the start of the table name and a hash of the whole.
 */
export function stagingTableName(
  table: string,
  attempt: string,
  stagedAt: Date,
  maxLength: number
): string {
  const day = stagedAt.toISOString().slice(0, 10).replaceAll('-', '');
  const tag = createHash('sha256').update(attempt).digest('hex').slice(0, 12);
  const prefix = `${RESERVED_TABLE_PREFIX}${day}_${tag}_`;
  if (prefix.length + table.length <= maxLength) return `${prefix}${table}`;
  const hash = createHash('sha256').update(table).digest('hex').slice(0, 8);
  const room = maxLength - prefix.length - hash.length - 1;
  if (room < 1) {
    throw new CommandError(`A staging table name cannot fit in ${maxLength} characters.`, 2);
  }
  return `${prefix}${table.slice(0, room)}_${hash}`;
}

/** Leftover staging tables live this long before a later load in their schema drops them. */
export const STAGING_TABLE_MAX_AGE_DAYS = 3;

/**
 * Whether a table is a staging table of staged mode dated more than three days before `now`.
 * An attempt runs for less than a day, so a table this old belongs to an attempt that ended.
 * Merge staging tables (`_dogsled_stg_<table>`) never match: a table name cannot start with a
 * digit.
 */
export function isExpiredStagingTable(name: string, now: Date): boolean {
  const match = STAGING_TABLE_NAME.exec(name);
  if (!match) return false;
  const staged = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(staged)) return false;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return today - staged > STAGING_TABLE_MAX_AGE_DAYS * 24 * 60 * 60 * 1_000;
}
