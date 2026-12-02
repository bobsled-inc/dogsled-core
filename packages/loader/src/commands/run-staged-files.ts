import {
  assertPublishFits,
  publishRates,
  StagedTotals,
  StagingDiskGuard,
  type FreeDiskBytes,
} from '../runtime/staged/limits.js';
import {
  stagedFilePath,
  writeStagedManifest,
  type StagedFile,
  type StagedRunOptions,
} from '../runtime/staged/manifest.js';

/**
 * The files of one staged file load. Each converted file waits in the staged folder under a
 * numbered name, with the key it gets at publish. The manifest is written once the load ends:
 * a crashed load leaves only files in a folder its host deletes.
 */
export class StagedFiles {
  private readonly files: StagedFile[] = [];
  private readonly totals = new StagedTotals();
  private readonly guard: StagingDiskGuard;
  private next = 0;

  constructor(
    private readonly options: StagedRunOptions,
    private readonly dest: string,
    freeBytes?: FreeDiskBytes
  ) {
    this.guard = new StagingDiskGuard(options.dir, options.diskReserveBytes, freeBytes);
  }

  /** Where the next file goes, once the disk has room for about `bytes` more. */
  async reserve(bytes: number, extension: string): Promise<{ file: string; path: string }> {
    await this.guard.assertRoom(bytes, this.totals);
    const file = `${String(this.next).padStart(8, '0')}${extension}`;
    this.next += 1;
    return { file, path: stagedFilePath(this.options.dir, file) };
  }

  /** Record a staged file. Stops the load once publish could not finish before the deadline. */
  add(stream: string, file: string, destinationPath: string, bytes: number): void {
    this.files.push({ stream, file, destinationPath, bytes });
    this.totals.addFile(stream, bytes);
    assertPublishFits(this.options.deadlineAt, this.totals, publishRates(this.dest));
  }

  get stagedBytes(): number {
    return this.totals.fileBytes;
  }

  get count(): number {
    return this.files.length;
  }

  async finish(): Promise<void> {
    await writeStagedManifest(this.options.dir, {
      version: 1,
      attempt: this.options.attempt,
      dest: this.dest,
      complete: true,
      files: this.files,
      tables: [],
    });
  }
}
