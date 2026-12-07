import {
  BATCH_FORMATS,
  type BatchFormat,
  CommandError,
  isBatchFormat,
} from '@bobsled-inc/protocol';

import type { CursorKind } from '../runtime/cursor.js';
import type { StagingDiskOptions } from '../runtime/staging-disk.js';
import { parseResourceViaPair } from './default-via.js';
import type {
  ResourceInputMatrixConcurrencyMap,
  ResourceInputMatricesMap,
  ResourceInputsMap,
} from './resource-inputs.js';

export interface ExtractOptions {
  hostEnvNamesJson?: string;
  integration?: string;
  fullRefresh?: boolean;
  input?: string[];
  output?: string;
  defaultVia?: string;
  resourceVia?: Record<string, string>;
  resourceInputs?: ResourceInputsMap;
  resourceInputMatrices?: ResourceInputMatricesMap;
  resourceInputMatrixConcurrency?: ResourceInputMatrixConcurrencyMap;
  limit?: number;
  lint?: boolean;
  emitModelSpecSource?: boolean;
  embedConfigFile?: string;
  batch?: boolean;
  batchFormat?: BatchFormat;
  batchSize?: number;
  recordFilter?: (record: Record<string, unknown>) => boolean;
  sinceOverride?: string;
  untilValue?: string;
  cursorKind?: CursorKind;
  advanceState?: boolean;
  noStateWrite?: boolean;
  stateWrite?: boolean;
  timeout?: string;
  maxConsecutiveFailures?: string;
  outputDir?: string;
  plan?: string;
  stateBackend?: string;
  stateAuthEnv?: string;
  /** Where a pipeline wants the state of a file source, until its later stages have ended well. */
  stagedState?: string;
  /** With `stagedState`, hold the state of every source, not only file sources. Staged runs only. */
  holdAllState?: boolean;
  /** A folder on the disk a staged run keeps its data on until it publishes. */
  stagedDisk?: string;
  /** With `stagedDisk`: the bytes the run leaves free there. */
  stagedDiskReserve?: number;
  /** With `stagedDisk`: how many destinations stage the run's capture of the extract. */
  stagedCaptureDestinations?: number;
  /** Pipeline-scoped Snowflake warehouse selector (not persisted source config). */
  warehouse?: string;
  /** Trusted execution-only Snowflake query tag. */
  queryTag?: string;
}

export type ExtractCommandOptions = ExtractOptions & {
  /** Commander's camel-cased property name for `--resource-inputs-json`. */
  resourceInputsJson?: ResourceInputsMap;
  /** Commander's camel-cased property name for `--resource-input-matrices-json`. */
  resourceInputMatricesJson?: ResourceInputMatricesMap;
  /** Commander's camel-cased property name for `--resource-input-matrix-concurrency-json`. */
  resourceInputMatrixConcurrencyJson?: ResourceInputMatrixConcurrencyMap;
};

export function collectResourceVia(
  value: string,
  previous: Record<string, string>
): Record<string, string> {
  const { resource, via } = parseResourceViaPair(value);
  return { ...previous, [resource]: via };
}

/** A whole number of bytes, 0 or more. */
export function parseByteCount(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new CommandError(`Expected a whole number of bytes, received "${value}"`);
  }
  return Number(value);
}

/** The disk of a staged run, from `--staged-disk` and the flags that go with it. */
export function stagingDiskOptions(opts: ExtractOptions): StagingDiskOptions | undefined {
  if (opts.stagedDisk === undefined) {
    if (opts.stagedDiskReserve !== undefined || opts.stagedCaptureDestinations !== undefined) {
      throw new CommandError(
        '--staged-disk-reserve and --staged-capture-destinations need --staged-disk.'
      );
    }
    return undefined;
  }
  if (opts.stagedDiskReserve === undefined) {
    throw new CommandError('--staged-disk needs --staged-disk-reserve.');
  }
  return {
    folder: opts.stagedDisk,
    reserveBytes: opts.stagedDiskReserve,
    ...(opts.stagedCaptureDestinations === undefined
      ? {}
      : { captureDestinations: opts.stagedCaptureDestinations }),
  };
}

export function parseBatchFormat(value: string): BatchFormat {
  if (!isBatchFormat(value)) {
    throw new CommandError(
      `Invalid batch format "${value}". Must be one of: ${BATCH_FORMATS.join(', ')}.`
    );
  }
  return value;
}
