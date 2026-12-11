import { z } from 'zod';

import { ExtractorStateSchema } from '@bobsled-inc/extractor';
import type { SerializedErrorCause, VectorColumnReport } from '@bobsled-inc/protocol';
import { buildPipelineSummaryMessage, type PipelineSummary } from '../commands/pipeline-summary.js';

import type { PipelineExecutionStage } from '../commands/pipeline.js';
import type { VectorColumnsOptions } from '../commands/pipeline-vector-columns.js';
import type { ResolvedPipeline } from '../runner/config/loader.js';
import type { DogsledConfig } from '../runner/config/schema.js';
import type { SpawnFunction } from '../runtime/process.js';
import type { RunProjectPipelineStagedOptions, StagedPipelineRun } from './staged-run.js';

export const PipelineExecutionStateSchema = ExtractorStateSchema;

export type PipelineExecutionState = z.infer<typeof PipelineExecutionStateSchema>;
export type PipelineRunStatus = 'success' | 'failure' | 'cancelled';

export interface PipelineResourceMetrics {
  status: 'success' | 'failure' | 'skipped' | 'unknown';
  recordsExtracted: number;
  rowsLoaded: number;
  apiCalls: number;
  /** Extraction and embedding time, less `outputWaitMs`. */
  extractMs: number;
  loadMs: number;
  /** `extractMs`, `outputWaitMs` and `loadMs` together. */
  durationMs: number;
  /**
   * Set when the extractor waited for the next stage, such as a busy loader, to take its output.
   * The summary's `output_wait_ms`.
   */
  outputWaitMs?: number;
  error?: string;
  cause?: SerializedErrorCause;
  skippedReason?: string;
  /**
   * A copy Resource's per-file report, NDJSON, as a path relative to the Project root. Set when
   * the extractor finished the Resource. The METRIC line names it as `copy_report`.
   */
  copyReport?: string;
}

export interface PipelineRunMetrics {
  totalRecordsExtracted: number;
  totalRowsLoaded: number;
  totalApiCalls: number;
  resources: Record<string, PipelineResourceMetrics>;
}

export interface PipelineRunError {
  /**
   * `STAGING_DISK_FULL` and `STAGING_DEADLINE` mean a staged run stopped for disk or time before
   * it published anything; the message says why.
   */
  code:
    | 'PIPELINE_FAILED'
    | 'RUNTIME_ERROR'
    | 'STATE_READ_FAILED'
    | 'STAGING_DISK_FULL'
    | 'STAGING_DEADLINE';
  message: string;
  stage?: PipelineExecutionStage;
  resource?: string;
  cause?: SerializedErrorCause;
}

interface PipelineRunEventBase {
  sequence: number;
  timestamp: string;
  pipelineName: string;
}

export type PipelineRunEvent =
  | (PipelineRunEventBase & { type: 'run_started'; resources: string[] })
  | (PipelineRunEventBase & {
      type: 'stage_started' | 'stage_completed';
      stage: PipelineExecutionStage;
    })
  | (PipelineRunEventBase & {
      type: 'progress';
      stage: PipelineExecutionStage;
      metrics: PipelineRunMetrics;
    })
  | (PipelineRunEventBase & {
      type: 'run_completed';
      status: PipelineRunStatus;
      exitCode: number;
      metrics: PipelineRunMetrics;
    });

export type PipelineRunEventInput = PipelineRunEvent extends infer Event
  ? Event extends PipelineRunEventBase
    ? Omit<Event, keyof PipelineRunEventBase>
    : never
  : never;

export interface RunProjectPipelineOptions {
  projectRoot: string;
  pipelineName: string;
  configPath?: string;
  resources?: string[];
  fullRefresh?: boolean;
  /**
   * One-shot Snowflake schema reconciliation for the named resources. This is
   * an invocation override, not persisted pipeline configuration; callers must
   * also request an extractor full refresh so a destination truncation cannot
   * reload only an incremental slice.
   */
  reconcileSchema?: string[];
  outputDir?: string;
  logFile?: string;
  logFormat?: string;
  verbose?: boolean;
  quiet?: boolean;
  env?: NodeJS.ProcessEnv;
  declaredEnvNames?: readonly string[];
  /**
   * Set to `true` only when this host runs every `platform.models` profile and
   * signs in to the model provider itself. Project validation then accepts each
   * profile's own `api_key` name. Pipeline embeddings, sources, and
   * destinations keep their declaration rules. Defaults to `false`.
   */
  hostManagedModelAuth?: boolean;
  /** Cooperative cancellation signal. All active child processes are terminated and settled. */
  signal?: AbortSignal;
  /** Preview bound forwarded to the extractor's `--limit` contract. */
  maxRecords?: number;
  /** Trusted execution-only Snowflake warehouse selector for this run. */
  warehouse?: string;
  /**
   * Trusted physical warehouse for the singular materialized Snowflake destination;
   * never YAML-authored.
   */
  destinationWarehouse?: string;
  /** Trusted execution-only Snowflake query tag; never persisted to YAML. */
  queryTag?: string;
  /**
   * Invocation-local incremental state. When supplied, Dogsled uses an isolated
   * project-contained state backend and returns the resulting state.
   */
  state?: PipelineExecutionState;
  /** Receives immutable, ordered lifecycle and metric snapshots. */
  onEvent?: (event: PipelineRunEvent) => void;
  /**
   * Defer staged file uploads and eligible append or full-refresh writes until publish.
   * File copies, merges, and destination fallbacks write directly. A successful run returns
   * `staged` for the host to publish or discard. A failed run attempts to discard staging
   * before returning. Supported destinations: `STAGED_DESTINATION_TYPES`.
   */
  staged?: RunProjectPipelineStagedOptions;
  /**
   * The exact model and vector length of each vector column, from the host. Never read from
   * project files. Each vector column of a `provider: host` embed block then embeds with its
   * instructed model, carries a label that names it, and gets null vectors rather than vectors
   * of another model. The label holds only when every writer to the table is a run with this
   * option, one at a time; see "What a label can't guarantee" in
   * docs/reference/vector-column-labels.md. Needs one Snowflake, BigQuery, Postgres, ClickHouse or
   * Databricks destination and no staged mode. Without it, a run behaves as before.
   */
  vectorColumns?: VectorColumnsOptions;
}

export interface RunProjectPipelineDependencies {
  spawn?: SpawnFunction;
  metaUrl?: string;
  resolvePipeline?: PipelineRunProjectResolver;
  /** Free disk in a folder; tests replace it. */
  freeDiskBytes?: (folder: string) => Promise<number>;
  /** How often a staged run with several destinations reads the free disk; tests shorten it. */
  diskCheckIntervalMs?: number;
}

export interface ResolvePipelineRunOptions {
  projectRoot: string;
  configPath?: string;
  pipelineName: string;
  /**
   * The resources the run asked for by name. They are authoritative: the pipeline's
   * resource selectors are not expanded, so a run that holds only part of the
   * Project's files still resolves exactly these resources.
   */
  resources?: readonly string[];
}

export interface ResolvedPipelineRunProject {
  config: DogsledConfig;
  pipeline: ResolvedPipeline;
  projectRoot: string;
  warnings: string[];
}

export type PipelineRunProjectResolver = (
  options: ResolvePipelineRunOptions,
  resolveDefault: (options: ResolvePipelineRunOptions) => Promise<ResolvedPipelineRunProject>
) => Promise<ResolvedPipelineRunProject>;

export interface RunProjectPipelineResult {
  exitCode: number;
  status: PipelineRunStatus;
  pipelineName: string;
  resources: string[];
  startedAt: string;
  completedAt: string;
  durationMs: number;
  metrics: PipelineRunMetrics;
  errors: PipelineRunError[];
  warnings: string[];
  /** The resulting state. A staged run returns it from `staged.publish()` instead. */
  state?: PipelineExecutionState;
  /** What a staged run that succeeded left in staging. Publish or discard it exactly once. */
  staged?: StagedPipelineRun;
  /** One report per vector column, set only for a run with `vectorColumns`. */
  vectorColumns?: VectorColumnReport[];
}

export function emptyPipelineRunMetrics(): PipelineRunMetrics {
  return {
    totalRecordsExtracted: 0,
    totalRowsLoaded: 0,
    totalApiCalls: 0,
    resources: {},
  };
}

export function pipelineRunMetricsFromSummary(
  summary: PipelineSummary,
  integration: string,
  redact: (value: string) => string = (value) => value
): PipelineRunMetrics {
  const message = buildPipelineSummaryMessage(summary, integration);
  return {
    totalRecordsExtracted: message.total_records_extracted,
    totalRowsLoaded: message.total_rows_loaded,
    totalApiCalls: message.total_api_calls,
    resources: Object.fromEntries(
      Object.entries(message.streams).map(([resource, stream]) => {
        const cause = summary.streams.get(resource)?.cause;
        const copyReport = summary.streams.get(resource)?.copy_report;
        return [
          resource,
          {
            status: stream.status,
            recordsExtracted: stream.records_extracted,
            rowsLoaded: stream.rows_loaded,
            apiCalls: stream.api_calls,
            extractMs: stream.extract_ms,
            loadMs: stream.load_ms,
            durationMs: stream.duration_ms,
            ...(stream.output_wait_ms ? { outputWaitMs: stream.output_wait_ms } : {}),
            ...(stream.error ? { error: redact(stream.error) } : {}),
            ...(cause ? { cause: structuredClone(cause) } : {}),
            ...(stream.skipped_reason ? { skippedReason: redact(stream.skipped_reason) } : {}),
            ...(copyReport ? { copyReport } : {}),
          },
        ];
      })
    ),
  };
}
