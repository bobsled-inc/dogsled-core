import * as fs from 'node:fs/promises';

import type { ListedFile } from '../framework/core/index.js';

/** Free bytes on the disk that holds a folder. */
export type FreeDiskBytes = (folder: string) => Promise<number>;

export const freeDiskBytes: FreeDiskBytes = async (folder) => {
  const stats = await fs.statfs(folder);
  return Number(stats.bavail) * Number(stats.bsize);
};

/** What a staged run tells its extractor about the disk its staged data waits on. */
export interface StagingDiskOptions {
  /** A folder on that disk. */
  folder: string;
  /** Bytes the run leaves free. */
  reserveBytes: number;
  /**
   * Set when the run captures the whole extract and its destinations then each stage the capture:
   * how many destinations there are.
   */
  captureDestinations?: number;
  /** Tests replace it. */
  freeDiskBytes?: FreeDiskBytes;
}

/** What a file of unknown size is taken to need while staged. */
const UNKNOWN_SIZE_STAGED_BYTES = 256 * 1024 ** 2;

/** Added to what a file of known size is taken to need while staged. */
const STAGED_FILE_OVERHEAD_BYTES = 16 * 1024 ** 2;

/** The least a file is taken to grow while staged, as a multiple of its size. */
const MIN_STAGED_GROWTH = 3;

/** The most a file is taken to grow while staged, as a multiple of its size. */
const MAX_STAGED_GROWTH = 50;

/** How much the run's files must hold before the disk they took sets how much files grow. */
const MIN_GROWTH_SAMPLE_BYTES = 64 * 1024 ** 2;

/** Why a file Resource left files for the next run, in the words of `maxFilesReachedMessage`. */
export function stagingDiskStopMessage(resourceName: string, filesLeft: number): string {
  return (
    `Resource ${resourceName} stopped early because staging is near the disk limit, with ` +
    `${filesLeft} more file${filesLeft === 1 ? '' : 's'} to read. The next run continues with them.`
  );
}

/**
 * The disk a staged run keeps its data on until it publishes. A file Resource that reads rows or
 * documents asks before each file whether the file fits, and leaves it and the rest for the next
 * run when it does not. Each run reads at least one file, so a backlog always moves. The loaders'
 * own disk checks, which fail the run, still catch what this estimate misses: the run's first
 * file, and a file that grows much more than the files read before it.
 *
 * The Resources of a run share the disk in the order the run reads them, so a later Resource can
 * wait while an earlier one reads a backlog. Only the run's first file skips the check: a later
 * Resource's first file let onto a disk the check found full would make a loader fail the run, and
 * every retry would fail the same way.
 */
export class StagingDisk {
  private filesRead = 0;
  /** The free disk before the file being read, when it could be read. */
  private freeBeforeFile: number | undefined;
  /** The size of the files whose read was measured, and the disk those reads took. */
  private sampledBytes = 0;
  private sampledUse = 0;

  private constructor(
    private readonly options: StagingDiskOptions,
    private readonly free: FreeDiskBytes,
    /** Undefined when the free disk could not be read. */
    private readonly freeAtStart: number | undefined
  ) {}

  /** Reads the free disk once, before the run stages anything. */
  static async open(options: StagingDiskOptions): Promise<StagingDisk> {
    const free = options.freeDiskBytes ?? freeDiskBytes;
    const freeAtStart = await free(options.folder).catch(() => undefined);
    return new StagingDisk(options, free, freeAtStart);
  }

  /**
   * Whether the run may read this file. A disk whose free space can't be read lets it. Call it
   * just before reading the file.
   */
  async fits(file: Pick<ListedFile, 'size'>): Promise<boolean> {
    const free = await this.readFree();
    this.freeBeforeFile = free;
    if (this.filesRead === 0 || free === undefined) return true;
    const next = this.stagedBytes(file);
    const { reserveBytes, captureDestinations } = this.options;
    // A loader stages each file as the extractor sends it.
    if (captureDestinations === undefined) return free - next >= reserveBytes;
    if (this.freeAtStart === undefined) return true;
    // The capture, and at most as much again for each destination that stages it.
    const used = this.freeAtStart - free;
    return (used + next) * (1 + captureDestinations) <= this.freeAtStart - reserveBytes;
  }

  /**
   * Counts a file the run has read, just after it emitted the file's records, and measures the
   * disk the read took against its listed size, or else the bytes downloaded for it.
   */
  async fileRead(file: Pick<ListedFile, 'size'>, downloadedBytes: number): Promise<void> {
    this.filesRead += 1;
    const before = this.freeBeforeFile;
    this.freeBeforeFile = undefined;
    const after = before === undefined ? undefined : await this.readFree();
    if (before === undefined || after === undefined) return;
    this.sampledBytes += file.size ?? downloadedBytes;
    this.sampledUse += Math.max(0, before - after);
  }

  private async readFree(): Promise<number | undefined> {
    try {
      return await this.free(this.options.folder);
    } catch {
      return undefined;
    }
  }

  /**
   * The disk a file is taken to need while staged: its size times three, or times what the files
   * this run read took for each byte when that is more, as when compressed files expand. That
   * counts only once the files read hold enough to measure, and stops at fifty times.
   */
  private stagedBytes(file: Pick<ListedFile, 'size'>): number {
    if (file.size === undefined) return UNKNOWN_SIZE_STAGED_BYTES;
    const seen =
      this.sampledBytes < MIN_GROWTH_SAMPLE_BYTES ? 0 : this.sampledUse / this.sampledBytes;
    const growth = Math.min(MAX_STAGED_GROWTH, Math.max(MIN_STAGED_GROWTH, seen));
    return growth * file.size + STAGED_FILE_OVERHEAD_BYTES;
  }
}
