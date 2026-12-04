import type { WriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { CommandError } from '@bobsled-inc/protocol';

import { buildLogMessage, writeLogLine } from './pipeline-log-lines.js';
import type { PipelineSummary } from './pipeline-summary.js';

/** A report of 10,000 lines with 1,024-byte keys stays well under this. */
const MAX_COPY_REPORT_BYTES = 64 * 1024 * 1024;

/**
 * Fills `destination_checksum` in each copy report the extractor wrote, from the checksum the
 * loader's destination stored for the file. The extractor cannot see the destination, and the
 * loader cannot write to the extractor, so the pipeline that runs both joins them by relative key.
 */
export async function fillCopyReportChecksums(
  summary: PipelineSummary,
  runDir: string
): Promise<void> {
  for (const [stream, info] of summary.streams) {
    const checksums = info.destination_checksums;
    if (info.copy_report === undefined || checksums === undefined || checksums.size === 0) {
      continue;
    }
    const file = path.resolve(runDir, info.copy_report);
    const relative = path.relative(runDir, file);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new CommandError(`The copy report of ${stream} is outside the run's folder.`);
    }
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > MAX_COPY_REPORT_BYTES) {
      throw new CommandError(`The copy report of ${stream} is not a file of at most 64 MiB.`);
    }
    const lines = (await fs.readFile(file, 'utf8')).split('\n').filter((line) => line !== '');
    let filled = 0;
    const out = lines.map((line) => {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const key = entry['relative_key'];
      const checksum = typeof key === 'string' ? checksums.get(key) : undefined;
      if (checksum === undefined) return line;
      filled += 1;
      return JSON.stringify({ ...entry, destination_checksum: checksum });
    });
    if (filled === 0) continue;
    const temp = `${file}.${process.pid}.tmp`;
    try {
      await fs.writeFile(temp, out.map((line) => `${line}\n`).join(''), { mode: 0o600 });
      await fs.rename(temp, file);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
}

/**
 * Fills the copy reports after the run, as `fillCopyReportChecksums` does. A failure leaves the
 * report as the extractor wrote it and logs a warning: it never changes how the run ended.
 */
export async function fillCopyReports(
  summary: PipelineSummary,
  runDir: string,
  logStream?: WriteStream
): Promise<void> {
  try {
    await fillCopyReportChecksums(summary, runDir);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const message = `Could not add the destination checksums to the copy report: ${reason}`;
    writeLogLine(JSON.stringify(buildLogMessage('warn', message)), logStream);
  }
}
