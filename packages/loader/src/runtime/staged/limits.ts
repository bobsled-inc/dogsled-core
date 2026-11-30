/**
 * Limits that stop a staged load early, before it stages work that publish could never finish:
 * the free disk staged files need, and the time publish needs before the attempt's deadline.
 * Both fail with a plain message that says nothing was published.
 */

import * as fs from 'node:fs/promises';

import { CommandError } from '@bobsled-inc/protocol';

export type FreeDiskBytes = (folder: string) => Promise<number>;

export const freeDiskBytes: FreeDiskBytes = async (folder) => {
  const stats = await fs.statfs(folder);
  return Number(stats.bavail) * Number(stats.bsize);
};

/** What a staged load has staged so far. */
export class StagedTotals {
  files = 0;
  fileBytes = 0;
  rows = 0;
  readonly streams = new Set<string>();
  /** Staged bytes per staging table. */
  readonly tableBytes = new Map<string, number>();

  addFile(stream: string, bytes: number): void {
    this.files += 1;
    this.fileBytes += bytes;
    this.streams.add(stream);
  }

  addTableLoad(stream: string, staging: string, bytes: number, rows: number): void {
    this.tableBytes.set(staging, (this.tableBytes.get(staging) ?? 0) + bytes);
    this.rows += rows;
    this.streams.add(stream);
  }
}

export function formatBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return unit === 0 ? `${bytes} bytes` : `${value.toFixed(1)} ${units[unit]}`;
}

function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

export const STAGING_DISK_FULL = 'staging_disk_full';
export const STAGING_DEADLINE = 'staging_deadline';

/** Whether an error is a staged load stopping for disk or time; its message is already plain. */
export function isStagingLimitError(error: unknown): error is CommandError {
  const code = (error instanceof CommandError ? error.payload : undefined) as
    { code?: unknown } | undefined;
  return code?.code === STAGING_DISK_FULL || code?.code === STAGING_DEADLINE;
}

/**
 * Refuses a staged file that would leave less free disk than the reserve. It checks before each
 * write, so a load stops with a clear message well before the disk fills mid-file.
 */
export class StagingDiskGuard {
  private budget: number | undefined;

  constructor(
    private readonly folder: string,
    private readonly reserveBytes: number,
    private readonly freeBytes: FreeDiskBytes = freeDiskBytes
  ) {}

  async assertRoom(nextBytes: number, totals: StagedTotals): Promise<void> {
    const free = await this.freeBytes(this.folder);
    this.budget ??= Math.max(0, free - this.reserveBytes) + totals.fileBytes;
    if (free - nextBytes >= this.reserveBytes) return;
    throw new CommandError(
      `Stopped before publishing: this run's files need more disk than this machine has free. ` +
        `It staged ${formatBytes(totals.fileBytes)} of the ${formatBytes(this.budget)} it can hold, ` +
        `in ${totals.files} files from ${totals.streams.size} streams, and ` +
        `${formatBytes(this.reserveBytes)} must stay free. Nothing was published, so the next ` +
        `run starts from the same place. Split the pipeline's resources across more pipelines, ` +
        `or have each run read less (for example, lower limits.max_files_per_run).`,
      1,
      { code: STAGING_DISK_FULL }
    );
  }
}

/** Upload lanes per file destination at publish. */
export const FILE_PUBLISH_LANES = 16;
/** Table lanes per warehouse destination at publish. */
export const TABLE_PUBLISH_LANES = 4;

export interface PublishRates {
  /** Bytes a table publish moves per second. */
  tableBytesPerSecond: number;
  /** Tables published at once. */
  tableLanes: number;
}

const MB = 1_000_000;

/** Starting floors, not measurements: the loader logs publish times to tune them. */
export function publishRates(dest: string): PublishRates {
  switch (dest) {
    case 'postgres':
      return { tableBytesPerSecond: 20 * MB, tableLanes: TABLE_PUBLISH_LANES };
    default:
      return { tableBytesPerSecond: 50 * MB, tableLanes: TABLE_PUBLISH_LANES };
  }
}

/**
 * Time publish needs for what is staged: 10 minutes, plus files at 20 MB/s and 50 ms each over
 * 16 lanes, plus each table at its rate (at least 30 s) over the table lanes.
 */
export function publishReserveMs(totals: StagedTotals, rates: PublishRates): number {
  const fileMs = (totals.fileBytes / (20 * MB)) * 1_000 + (totals.files * 50) / FILE_PUBLISH_LANES;
  let tableMs = 0;
  for (const bytes of totals.tableBytes.values()) {
    tableMs += Math.max(30_000, (bytes / rates.tableBytesPerSecond) * 1_000);
  }
  return 10 * 60_000 + fileMs + tableMs / rates.tableLanes;
}

/** Margin kept before the deadline itself, so completion still fits after publish. */
const DEADLINE_MARGIN_MS = 10 * 60_000;

/**
 * Stops a staged load once publishing what it staged could no longer finish before the attempt's
 * deadline. Checked after every flush, it saves the hours a run would spend on rows it could
 * never publish.
 */
export function assertPublishFits(
  deadlineAt: Date | undefined,
  totals: StagedTotals,
  rates: PublishRates,
  now: Date = new Date()
): void {
  if (deadlineAt === undefined) return;
  const reserve = publishReserveMs(totals, rates);
  if (now.getTime() + reserve <= deadlineAt.getTime() - DEADLINE_MARGIN_MS) return;
  const staged = [
    totals.files > 0 ? `${formatBytes(totals.fileBytes)} in ${totals.files} files` : undefined,
    totals.tableBytes.size > 0
      ? `${totals.rows.toLocaleString('en-US')} rows in ${totals.tableBytes.size} tables`
      : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(' and ');
  throw new CommandError(
    `Stopped before publishing: this run staged ${staged || 'its data'}, which needs about ` +
      `${formatDuration(reserve)} to publish, and the run must end by ${deadlineAt.toISOString()}. ` +
      `Nothing was published, so the next run starts from the same place. Split the pipeline's ` +
      `resources across more pipelines.`,
    1,
    { code: STAGING_DEADLINE }
  );
}
