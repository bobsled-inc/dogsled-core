/**
 * Publish and discard for a staged load. Publish moves what waits in staging to where readers find
 * it: each staged file goes to its final key, and each staging table's rows go into the target in
 * one transaction. Work runs in lanes, largest first, and a gate is asked before each unit starts,
 * so a host can stop new work at any time while the units already started finish.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { CommandError } from '@bobsled-inc/protocol';

import type { StagingDestination } from '../destinations/database.js';
import type { FileDestination } from '../destinations/types.js';
import { FILE_PUBLISH_LANES, TABLE_PUBLISH_LANES } from './limits.js';
import {
  STAGED_FILES_FOLDER,
  STAGED_MANIFEST_FILE,
  stagedFilePath,
  writeStagedManifest,
  type StagedFile,
  type StagedManifest,
  type StagedTable,
} from './manifest.js';

export class StagedPublishOutcomeUnknownError extends CommandError {
  constructor(
    message: string,
    readonly jobId: string,
    readonly location: string | undefined
  ) {
    super(message, 1, { code: 'staged_publish_outcome_unknown', jobId, location });
  }
}

/** Asked before each unit starts; false starts nothing more. */
export type PublishGate = () => Promise<boolean>;

/** A file or table of a staged load, as publish names it. */
export interface PublishUnitRef {
  /** `file:<key>` or `table:<schema>.<table>`. */
  unit: string;
  stream: string;
}

export interface PublishedUnit extends PublishUnitRef {
  /** Where readers find it: the file's URI, or the table. */
  target: string;
  bytes: number;
  rows?: number;
  /**
   * The destination found no staging table and moved nothing. An earlier try may have published
   * the table, or something else may have dropped it, such as the sweep of a later staged load.
   */
  alreadyPublished?: boolean;
  ms: number;
}

export interface PublishOutcome {
  published: PublishedUnit[];
  /** Units that failed. A failure starts nothing more. */
  failed: string[];
  /** Units never started, because the gate closed or a unit failed. */
  left: string[];
  /** Why publish stopped early. */
  stopped?: 'gate' | 'failure';
  failure?: { unit: string; error: unknown };
}

export interface PublishOptions {
  gate?: PublishGate;
  lanes?: number;
  onStart?: (unit: PublishUnitRef) => void;
  onPublished?: (unit: PublishedUnit) => void;
  onFailed?: (unit: PublishUnitRef, error: unknown) => void;
  now?: () => number;
}

interface LaneUnit extends PublishUnitRef {
  bytes: number;
}

/**
 * Run units in lanes, largest first. A lane asks the gate each time it takes a unit; once the
 * gate says no, or a unit fails, no lane starts another, and units already started run to their
 * end.
 */
export async function runPublishLanes<T extends LaneUnit>(
  units: readonly T[],
  lanes: number,
  gate: PublishGate,
  run: (unit: T) => Promise<void>,
  hooks: Pick<PublishOptions, 'onStart' | 'onFailed'> = {}
): Promise<{
  done: T[];
  failed: T[];
  left: T[];
  stopped?: 'gate' | 'failure';
  failure?: { unit: T; error: unknown };
}> {
  const queue = [...units].sort((left, right) => right.bytes - left.bytes);
  const done: T[] = [];
  const failed: T[] = [];
  let next = 0;
  let stopped: 'gate' | 'failure' | undefined;
  let failure: { unit: T; error: unknown } | undefined;
  const lane = async (): Promise<void> => {
    while (stopped === undefined && next < queue.length) {
      let open: boolean;
      try {
        open = await gate();
      } catch {
        open = false;
      }
      if (!open) {
        stopped ??= 'gate';
        return;
      }
      if (stopped !== undefined || next >= queue.length) return;
      const unit = queue[next]!;
      next += 1;
      hooks.onStart?.({ unit: unit.unit, stream: unit.stream });
      try {
        await run(unit);
        done.push(unit);
      } catch (error) {
        failed.push(unit);
        failure ??= { unit, error };
        stopped = 'failure';
        hooks.onFailed?.({ unit: unit.unit, stream: unit.stream }, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(lanes, queue.length)) }, lane));
  return {
    done,
    failed,
    left: queue.slice(next),
    ...(stopped ? { stopped } : {}),
    ...(failure ? { failure } : {}),
  };
}

const openGate: PublishGate = async () => true;

function outcome(
  published: PublishedUnit[],
  result: Awaited<ReturnType<typeof runPublishLanes<LaneUnit>>>
): PublishOutcome {
  return {
    published,
    failed: result.failed.map((unit) => unit.unit),
    left: result.left.map((unit) => unit.unit),
    ...(result.stopped ? { stopped: result.stopped } : {}),
    ...(result.failure
      ? { failure: { unit: result.failure.unit.unit, error: result.failure.error } }
      : {}),
  };
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(
    () => true,
    () => false
  );
}

/**
 * Upload staged files to their final keys, the same keys and bytes a load without staged mode
 * writes. A file already gone from the folder was published before, so a second publish skips it.
 */
export async function publishStagedFiles(
  dir: string,
  manifest: StagedManifest,
  destination: FileDestination,
  options: PublishOptions = {}
): Promise<PublishOutcome> {
  const now = options.now ?? Date.now;
  const units = manifest.files.map((file) => ({ ...file, unit: `file:${file.destinationPath}` }));
  const published: PublishedUnit[] = [];
  const result = await runPublishLanes(
    units,
    options.lanes ?? FILE_PUBLISH_LANES,
    options.gate ?? openGate,
    async (file: StagedFile & LaneUnit) => {
      const local = stagedFilePath(dir, file.file);
      const started = now();
      let target = file.destinationPath;
      if (await exists(local)) {
        target = await destination.publish(local, file.destinationPath);
        await fs.rm(local, { force: true });
      }
      const unit = {
        unit: file.unit,
        stream: file.stream,
        target,
        bytes: file.bytes,
        ms: now() - started,
      };
      published.push(unit);
      options.onPublished?.(unit);
    },
    options
  );
  return outcome(published, result);
}

/** Move each staging table's rows into its target, one transaction per table. */
export async function publishStagedTables(
  manifest: StagedManifest,
  destination: StagingDestination,
  options: PublishOptions = {}
): Promise<PublishOutcome> {
  const now = options.now ?? Date.now;
  const units = manifest.tables.map((table) => ({
    ...table,
    unit: `table:${table.schema}.${table.table}`,
  }));
  const published: PublishedUnit[] = [];
  const result = await runPublishLanes(
    units,
    options.lanes ?? TABLE_PUBLISH_LANES,
    options.gate ?? openGate,
    async (table: StagedTable & LaneUnit) => {
      const started = now();
      // A destination that finds no staging table has nothing to move and reports no rows. An
      // earlier try may have published the table, or something else may have dropped it, such as
      // the sweep of a later staged load, and the destination cannot tell which. So the unit
      // reports the rows the run staged, and says when the destination found no table.
      const result = await destination.publishStagedTable(table);
      const unit: PublishedUnit = {
        unit: table.unit,
        stream: table.stream,
        target: `${table.schema}.${table.table}`,
        bytes: table.bytes,
        rows: table.rows,
        ...(result.alreadyPublished ? { alreadyPublished: true } : {}),
        ms: now() - started,
      };
      published.push(unit);
      options.onPublished?.(unit);
    },
    options
  );
  return outcome(published, result);
}

/**
 * Drop what a staged load left: its staging tables and its staged files, and then its manifest,
 * so a later publish finds nothing to publish instead of reporting success for files and tables
 * that are gone. Every table is tried even when one fails; the first failure is thrown at the end,
 * with the manifest kept, so a second discard still knows what to drop.
 *
 * The manifest is marked incomplete before anything goes. Publish refuses an incomplete manifest,
 * so a discard that stops part way, by a failed drop or a dead process, cannot leave a manifest
 * that publish still trusts while some of its tables or files are gone: publish would read each
 * missing one as already published, publish the rest, and report success.
 */
export async function discardStaged(
  dir: string,
  manifest: StagedManifest | undefined,
  destination: StagingDestination | undefined
): Promise<{ droppedTables: number }> {
  if (manifest?.complete) await writeStagedManifest(dir, { ...manifest, complete: false });
  let droppedTables = 0;
  let firstFailure: unknown;
  if (manifest && destination) {
    for (const table of manifest.tables) {
      try {
        await destination.dropStagingTable(table);
        droppedTables += 1;
      } catch (error) {
        firstFailure ??= error;
      }
    }
  }
  await fs.rm(path.join(dir, STAGED_FILES_FOLDER), { recursive: true, force: true });
  if (firstFailure !== undefined) throw firstFailure;
  await fs.rm(path.join(dir, STAGED_MANIFEST_FILE), { force: true });
  return { droppedTables };
}
