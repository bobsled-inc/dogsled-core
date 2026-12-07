import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { once } from 'node:events';
import * as path from 'node:path';
import * as readline from 'node:readline';

import {
  DEFAULT_STAGED_DISK_RESERVE_BYTES,
  formatBytes,
  freeDiskBytes,
  isStagedDestination,
  STAGED_DESTINATIONS,
  STAGING_DISK_FULL,
} from '@bobsled-inc/loader';
import { CommandError } from '@bobsled-inc/protocol';

import type { NamedDestination } from '../runner/config/schema.js';
import type { PipelineSummary } from './pipeline-summary.js';

/**
 * Staged pipeline data and held extractor state wait under one private folder. The host
 * publishes or discards that data later.
 */
export interface PipelineStagedOptions {
  /** Private folder for every destination's staging and the state the run holds back. */
  root: string;
  /** The attempt label. Each loader also uses a unique value for its staging table names. */
  attempt: string;
  /** ISO 8601 deadline used to estimate whether publish fits. */
  deadlineAt?: string;
  /**
   * Bytes of disk a staged run leaves free: each loader stops before its files or buffered rows
   * would leave less, and so does the capture of a run with several destinations. Default: the
   * loader's, 8 GiB.
   */
  diskReserveBytes?: number;
}

/** One loader of a staged run. Publish and discard run it again with their own subcommand. */
export interface StagedLoadInvocation {
  /** The destination's name, or `default` for a run with one destination. */
  key: string;
  /** The destination type, such as s3 or postgres. */
  dest: string;
  /** The arguments the loader ran with; the first is `run`. */
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** The key of the one destination of a run without named destinations. */
export const SINGLE_DESTINATION_KEY = 'default';

export function stagedLoadDir(staged: PipelineStagedOptions, key: string): string {
  const name = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return path.join(staged.root, `load-${name}`);
}

/** The loader flags that make one destination's load write only to staging. */
export function stagedLoadArgs(staged: PipelineStagedOptions, key: string): string[] {
  return [
    '--staged-dir',
    stagedLoadDir(staged, key),
    '--staged-attempt',
    staged.attempt,
    ...(staged.deadlineAt ? ['--staged-deadline', staged.deadlineAt] : []),
    ...(staged.diskReserveBytes === undefined
      ? []
      : ['--staged-disk-reserve', `${staged.diskReserveBytes}B`]),
  ];
}

/**
 * The extractor flags that let a file Resource that reads rows or documents stop taking files
 * before its staged data would leave less than the reserve free, and leave the rest for the next
 * run. A run with several destinations adds how many stage its capture.
 */
export function stagedExtractArgs(
  staged: PipelineStagedOptions,
  captureDestinations: number | undefined
): string[] {
  const reserve = staged.diskReserveBytes ?? DEFAULT_STAGED_DISK_RESERVE_BYTES;
  return [
    '--staged-disk',
    staged.root,
    '--staged-disk-reserve',
    String(reserve),
    ...(captureDestinations === undefined
      ? []
      : ['--staged-capture-destinations', String(captureDestinations)]),
  ];
}

/**
 * Where a staged run keeps the extractor's held state until publish. With one destination the
 * extractor writes it here; with several, the run copies it here from its capture folder.
 */
export function stagedExtractorStatePath(staged: PipelineStagedOptions): string {
  return path.join(staged.root, 'extractor-state.json');
}

/** Where a run with several destinations keeps its captured STATE lines until publish. */
export function stagedStateCapturePath(staged: PipelineStagedOptions): string {
  return path.join(staged.root, 'state-capture.jsonl');
}

/**
 * Keep the state that the commit after publish saves from a fan-out run, whose capture folder the
 * run deletes. `source` is what `capturedStateSource` picked there: the state a file source held,
 * or the capture, which holds every row and whose STATE lines are a small part of it. Returns the
 * same pick for the kept copy.
 */
export async function keepCapturedState(
  [flag, file]: ['--staged-state' | '--capture-file', string],
  staged: PipelineStagedOptions
): Promise<['--staged-state' | '--capture-file', string]> {
  if (flag === '--staged-state') {
    const kept = stagedExtractorStatePath(staged);
    await fs.promises.copyFile(file, kept, fs.constants.COPYFILE_EXCL);
    return [flag, kept];
  }
  const kept = stagedStateCapturePath(staged);
  const output = fs.createWriteStream(kept, { flags: 'wx', mode: 0o600 });
  const lines = readline.createInterface({
    input: fs.createReadStream(file),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.startsWith('{') || !line.includes('"STATE"')) continue;
    if (!output.write(`${line}\n`)) await once(output, 'drain');
  }
  await new Promise<void>((resolve, reject) => {
    output.once('error', reject);
    output.end(() => resolve());
  });
  return [flag, kept];
}

/** Staged mode supports only some destinations; refuse a run that loads into another. */
export function assertStagedPipelineDestinations(
  dest: string,
  destinations: readonly NamedDestination[] | undefined
): void {
  const types = destinations?.length ? destinations.map((destination) => destination.type) : [dest];
  const unsupported = types.filter((type) => !isStagedDestination(type));
  if (unsupported.length > 0) {
    throw new CommandError(
      `Staged mode does not support ${[...new Set(unsupported)].join(', ')}. It supports ` +
        `${STAGED_DESTINATIONS.join(', ')}.`,
      2
    );
  }
}

/** How often a staged run with several destinations reads the free disk of its capture folder. */
const CAPTURE_DISK_CHECK_MS = 2_000;

/**
 * A run with several destinations writes everything the extractor sends into a capture file before
 * a loader starts. A staged run keeps the same disk free as its loaders do: when less than the
 * reserve is left, it records why on the summary, in plain words, and stops the extractor, so the
 * host reads the reason instead of a full disk. Returns the function that ends the watch.
 */
export function watchCaptureDisk(
  folder: string,
  summary: PipelineSummary,
  producers: readonly ChildProcess[],
  dependencies: {
    freeDiskBytes?: (folder: string) => Promise<number>;
    diskCheckIntervalMs?: number;
  } = {},
  staged?: Pick<PipelineStagedOptions, 'diskReserveBytes'>
): () => void {
  const free = dependencies.freeDiskBytes ?? freeDiskBytes;
  const reserve = staged?.diskReserveBytes ?? DEFAULT_STAGED_DISK_RESERVE_BYTES;
  let ended = false;
  const check = async (): Promise<void> => {
    if (ended || summary.stop) return;
    let available: number;
    try {
      available = await free(folder);
    } catch {
      return;
    }
    if (ended || available >= reserve) return;
    summary.stop = {
      code: STAGING_DISK_FULL,
      message:
        `Stopped before publishing: the rows this run extracted need more disk than this ` +
        `machine has free, and ${formatBytes(reserve)} must stay free. Staged data remains unpublished. ` +
        `The next run starts from the same place. Split the pipeline's resources across ` +
        `more pipelines, or have each run read less.`,
    };
    for (const child of producers) {
      if (child.exitCode == null) child.kill('SIGTERM');
    }
  };
  void check();
  const timer = setInterval(
    () => void check(),
    dependencies.diskCheckIntervalMs ?? CAPTURE_DISK_CHECK_MS
  );
  timer.unref();
  return () => {
    ended = true;
    clearInterval(timer);
  };
}
