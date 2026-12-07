import type { BigQueryTokenProvider } from '../bigquery-auth.js';
import type { LoaderLogger } from '../logger.js';

export interface BigQueryLoadJobResponse {
  status: { errors?: Array<{ message: string }> };
  statistics?: { load?: { outputRows?: string } };
}

export interface BigQueryTableLike {
  exists(): Promise<[boolean, ...unknown[]]>;
  load(
    source: string,
    metadata?: Record<string, unknown>
  ): Promise<[BigQueryLoadJobResponse, ...unknown[]]>;
  createLoadJob?(
    source: string,
    metadata?: Record<string, unknown>
  ): Promise<[BigQueryJobLike, ...unknown[]]>;
  getMetadata(): Promise<
    [
      {
        schema?: {
          fields?: Array<{ name: string; type: string; mode?: string; description?: string }>;
        };
        clustering?: { fields?: string[] };
        timePartitioning?: { field?: string; type?: string };
        labels?: Record<string, string>;
        type?: string;
        externalDataConfiguration?: unknown;
        /** Where the dataset, and so the table, lives. `jobs.get` needs it for a single-region job. */
        location?: string;
      },
      ...unknown[],
    ]
  >;
  setMetadata(metadata: Record<string, unknown>): Promise<unknown>;
}

export interface BigQueryJobLike {
  cancel?(): Promise<unknown>;
  /** Operation completion promise supported by every real BigQuery Job. */
  promise?(): Promise<unknown>;
  getQueryResults(): Promise<[Record<string, unknown>[], ...unknown[]]>;
  /**
   * Snapshot from job creation. `getQueryResults()` does NOT refresh it, so
   * completion-only statistics are absent here; call getMetadata() afterward.
   */
  metadata?: {
    status?: { errors?: Array<{ message: string }> };
    statistics?: {
      query?: { numDmlAffectedRows?: string };
      load?: { outputRows?: string };
    };
  };
  getMetadata?(): Promise<
    [
      {
        status?: {
          errors?: Array<{ message: string }>;
          /** `PENDING`, `RUNNING` or `DONE`. A job that is `DONE` with an `errorResult` failed. */
          state?: string;
          errorResult?: { message?: string; reason?: string };
        };
        statistics?: {
          query?: { numDmlAffectedRows?: string };
          load?: { outputRows?: string };
        };
      },
      ...unknown[],
    ]
  >;
}

export interface BigQueryDatasetLike {
  exists(): Promise<[boolean, ...unknown[]]>;
  create(): Promise<unknown>;
  table(name: string): BigQueryTableLike;
  createQueryJob(options: {
    query: string;
    location?: string;
    labels?: Record<string, string>;
  }): Promise<[BigQueryJobLike, ...unknown[]]>;
}

export interface BigQueryClientLike {
  dataset(name: string): BigQueryDatasetLike;
  createQueryJob(options: {
    query: string;
    location?: string;
    labels?: Record<string, string>;
    params?: Record<string, unknown>;
    /** The job's ID. BigQuery refuses a second job with the same ID, with a 409. */
    jobId?: string;
  }): Promise<[BigQueryJobLike, ...unknown[]]>;
  /** A handle to a job that exists already, by its ID. */
  job?(id: string, options?: { location?: string }): BigQueryJobLike;
}

export interface BigQueryDestinationOptions {
  projectId?: string;
  datasetId: string;
  location?: string;
  keyFilename?: string;
  credentials?: Record<string, unknown>;
  accessToken?: string;
  tokenProvider?: BigQueryTokenProvider;
  client?: BigQueryClientLike;
  stagingFormat?: 'parquet' | 'jsonl';
  tempDir?: string;
  gcsStagingBucket?: string;
  gcsStagingPrefix?: string;
  logger?: LoaderLogger;
  /**
   * When the attempt must have published by (`load publish` passes `--staged-deadline`). A failed
   * staged publish waits for BigQuery to say how its job ended, and then cancels a job that still
   * runs. It works the wait out when it starts to wait: the time left before this deadline, less
   * ten minutes, and at least ten minutes. With no deadline the wait is thirty minutes.
   */
  publishDeadlineAt?: Date;
}
