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

/** The least disk a file is taken to need while staged, and what a file of unknown size needs. */
export const MIN_STAGED_FILE_BYTES = 256 * 1024 ** 2;

/** Three times the file's size, for its download and the rows staged from it, and 256 MiB at least. */
export function stagedFileBytes(file: Pick<ListedFile, 'size'>): number {
  return Math.max(3 * (file.size ?? 0), MIN_STAGED_FILE_BYTES);
}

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
 * own disk checks, which fail the run, still catch what this estimate misses.
 */
export class StagingDisk {
  private filesRead = 0;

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

  /** Counts a file the run has read. */
  fileRead(): void {
    this.filesRead += 1;
  }

  /** Whether the run may read this file. A disk whose free space can't be read lets it. */
  async fits(file: Pick<ListedFile, 'size'>): Promise<boolean> {
    if (this.filesRead === 0) return true;
    let free: number;
    try {
      free = await this.free(this.options.folder);
    } catch {
      return true;
    }
    const next = stagedFileBytes(file);
    const { reserveBytes, captureDestinations } = this.options;
    // A loader stages each file as the extractor sends it.
    if (captureDestinations === undefined) return free - next >= reserveBytes;
    if (this.freeAtStart === undefined) return true;
    // The capture, and at most as much again for each destination that stages it.
    const used = this.freeAtStart - free;
    return (used + next) * (1 + captureDestinations) <= this.freeAtStart - reserveBytes;
  }
}
