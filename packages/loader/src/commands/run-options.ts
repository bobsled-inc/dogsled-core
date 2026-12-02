import { randomUUID } from 'node:crypto';

import type { Command } from 'commander';

import { CommandError, parsePositiveInt } from '@bobsled-inc/protocol';

import {
  DEFAULT_STAGED_DISK_RESERVE_BYTES,
  type StagedRunOptions,
} from '../runtime/staged/manifest.js';
import { parseSnowflakeWorkloadIdentityToken } from './run-cli.js';
import { parseMemorySize } from './run-helpers.js';
import {
  collectReconcileSchema,
  createStreamLoadStrategyOption,
  createStreamSchemaBehaviorOption,
  createStreamTableOption,
  createStreamTableOwnershipMarkerOption,
} from './stream-overrides.js';

/**
 * The destination and load options of `load run`. `load publish` and `load discard` take the same
 * ones, so a host runs them with the arguments of the run that staged the data.
 */
export function addLoadOptions(command: Command): Command {
  return command
    .option('--format <format>', 'Output format: jsonl, csv, parquet, or arrow')
    .option(
      '--dest <dest>',
      'Destination: local, gcs, s3, duckdb, ducklake, sqlite, bigquery, snowflake, postgres, mysql, mssql, databricks, clickhouse, turbopuffer, elasticsearch, chroma, or pgvector',
      'local'
    )
    .option('--output-dir <dir>', 'Local output directory', './output')
    .option('--gcs-bucket <bucket>', 'GCS bucket name')
    .option('--gcs-prefix <prefix>', 'GCS object prefix')
    .option('--s3-bucket <bucket>', 'S3 bucket name')
    .option('--s3-prefix <prefix>', 'S3 object prefix')
    .option('--s3-region <region>', 'AWS region')
    .option('--s3-role-arn <arn>', 'AWS IAM role ARN for assume-role credentials')
    .option('--s3-external-id <id>', 'AWS external ID for assume-role credentials')
    .option(
      '--stream-subfolder <path>',
      'Folder added inside each stream folder for local, gcs and s3 destinations (for example data/run-1)'
    )
    .option(
      '--object-metadata <json>',
      'JSON object of text values stored as metadata on each file a copy writes to gcs and s3 destinations (for example \'{"team":"data"}\'); no $NAME in a value is expanded'
    )
    .option('--db-path <path>', 'DuckDB database file path')
    .option('--ducklake-catalog-url <url>', 'DuckLake catalog URL')
    .option('--ducklake-data-path <path>', 'DuckLake data path')
    .option('--ducklake-alias <alias>', 'DuckLake attach alias', 'lake')
    .option('--target-schema <schema>', 'Schema for DuckDB, DuckLake, SQLite, Snowflake', 'main')
    .option('--project-id <id>', 'BigQuery project ID')
    .option('--dataset-id <id>', 'BigQuery dataset ID')
    .option('--location <location>', 'BigQuery location')
    .option('--key-filename <path>', 'BigQuery service account key file')
    .option(
      '--bq-access-token <token>',
      'BigQuery pre-minted OAuth access token (mirrors dbt-bigquery oauth-secrets); takes precedence over --key-filename'
    )
    .option(
      '--bq-token-command <command>',
      'Shell command printing JSON {"access_token","expires_at"} for a refreshable BigQuery/GCS token; refreshes mid-run. Takes precedence over --bq-access-token'
    )
    .option(
      '--load-strategy <strategy>',
      'Database load strategy: append, merge, or full_refresh (overrides per-stream)'
    )
    .addOption(createStreamLoadStrategyOption())
    .addOption(createStreamSchemaBehaviorOption())
    .addOption(createStreamTableOption())
    .addOption(createStreamTableOwnershipMarkerOption())
    .option(
      '--schema-behavior <mode>',
      'Schema contract behavior: evolve, strict, or freeze (overrides per-stream)'
    )
    .option(
      '--reconcile-schema <stream...>',
      'One-shot Snowflake schema reconciliation for a stream (repeatable; requires full_refresh)',
      collectReconcileSchema,
      []
    )
    .option('--log-format <format>', 'Log output format: text or json', 'text')
    .option('--memory-limit <size>', 'DuckDB memory limit (e.g., 2GB, 512MB)')
    .option(
      '--buffer-size <count>',
      'Number of records to buffer before flushing in streaming mode',
      parsePositiveInt,
      10_000
    )
    .option(
      '--target-file-size <mb>',
      'Target file size in MB for BigQuery load jobs',
      parsePositiveInt
    )
    .option('--staging-format <format>', 'BigQuery staging format: parquet or jsonl')
    .option('--gcs-staging-bucket <bucket>', 'GCS bucket for BigQuery staging files')
    .option('--gcs-staging-prefix <prefix>', 'GCS object prefix for BigQuery staging files')
    .option('--max-concurrent-loads <count>', 'Max concurrent load jobs', parsePositiveInt)
    .option('--checkpoint-dir <path>', 'Directory for saving checkpoint state')
    .option('--max-buffer-memory <size>', 'Max memory for record buffers (e.g., 512MB, 2GB)')
    .option('--metrics-file <path>', 'Write JSON metrics summary to this file')
    .option(
      '--max-load-jobs <count>',
      'Max BigQuery load jobs before backpressure (default 9000)',
      parsePositiveInt
    )
    .option('--table-prefix <prefix>', 'Prefix prepended to all table names (e.g. "vantage__")')
    .option('--sf-account <account>', 'Snowflake account identifier')
    .option('--sf-username <user>', 'Snowflake username')
    .option('--sf-password <pass>', 'Snowflake password')
    .option('--sf-access-token <token>', 'Snowflake pre-minted OIDC token; forces OAUTH')
    .option('--sf-token-command <command>', 'Command returning Snowflake OIDC token JSON')
    .option(
      '--sf-workload-identity-token <env>',
      'Snowflake workload identity token environment variable reference',
      parseSnowflakeWorkloadIdentityToken
    )
    .option('--sf-private-key-path <path>', 'Path to Snowflake private key file')
    .option('--sf-private-key-passphrase <pass>', 'Passphrase for Snowflake private key')
    .option('--sf-warehouse <wh>', 'Snowflake warehouse')
    .option('--sf-database <db>', 'Snowflake database')
    .option('--sf-role <role>', 'Snowflake role')
    .option('--query-tag <tag>', 'Trusted Snowflake query tag for this run')
    .option('--postgres-host <host>', 'Postgres host')
    .option('--postgres-port <port>', 'Postgres port', parsePositiveInt)
    .option('--postgres-database <db>', 'Postgres database')
    .option('--postgres-schema <schema>', 'Postgres schema', 'public')
    .option('--postgres-user <user>', 'Postgres username')
    .option('--postgres-password <pass>', 'Postgres password')
    .option('--postgres-ssl', 'Postgres SSL', false)
    .option('--mysql-host <host>', 'MySQL host')
    .option('--mysql-port <port>', 'MySQL port', parsePositiveInt)
    .option('--mysql-database <database>', 'MySQL database name')
    .option('--mysql-user <user>', 'MySQL user')
    .option('--mysql-password <password>', 'MySQL password')
    .option('--mysql-ssl', 'Use SSL for MySQL connection')
    .option('--databricks-host <host>', 'Databricks server hostname')
    .option('--databricks-http-path <path>', 'Databricks HTTP path')
    .option('--databricks-token <token>', 'Databricks access token')
    .option('--databricks-oauth-client-id <id>', 'Databricks OAuth M2M client ID')
    .option('--databricks-oauth-client-secret <secret>', 'Databricks OAuth M2M client secret')
    .option('--databricks-catalog <catalog>', 'Databricks catalog')
    .option('--databricks-schema <schema>', 'Databricks schema')
    .option('--clickhouse-host <host>', 'ClickHouse host')
    .option('--clickhouse-port <port>', 'ClickHouse port', parsePositiveInt)
    .option('--clickhouse-database <db>', 'ClickHouse database')
    .option('--clickhouse-username <user>', 'ClickHouse username')
    .option('--clickhouse-password <pass>', 'ClickHouse password')
    .option('--clickhouse-ssl', 'Use HTTPS for the ClickHouse connection', false)
    .option(
      '--clickhouse-vector-index',
      'Create a vector_similarity index for vector columns (ClickHouse 25.8+)',
      false
    )
    .option('--elasticsearch-host <host>', 'Elasticsearch host')
    .option('--elasticsearch-port <port>', 'Elasticsearch port', parsePositiveInt)
    .option('--elasticsearch-index <index>', 'Elasticsearch index name')
    .option('--elasticsearch-api-key <key>', 'Elasticsearch API key')
    .option('--elasticsearch-username <username>', 'Elasticsearch username')
    .option('--elasticsearch-password <password>', 'Elasticsearch password')
    .option('--elasticsearch-ssl', 'Use HTTPS for Elasticsearch connection', false)
    .option(
      '--elasticsearch-vector-dimension <dims>',
      'Elasticsearch vector dimension',
      parsePositiveInt
    )
    .option('--chroma-host <host>', 'Chroma server hostname')
    .option('--chroma-port <port>', 'Chroma port', parsePositiveInt)
    .option('--chroma-tenant <tenant>', 'Chroma tenant')
    .option('--chroma-database <database>', 'Chroma database')
    .option('--pgvector-host <host>', 'PgVector host')
    .option('--pgvector-port <port>', 'PgVector port', parsePositiveInt)
    .option('--pgvector-database <db>', 'PgVector database')
    .option('--pgvector-schema <schema>', 'PgVector schema', 'public')
    .option('--pgvector-user <user>', 'PgVector username')
    .option('--pgvector-password <pass>', 'PgVector password')
    .option('--pgvector-ssl', 'PgVector SSL', false)
    .option('--vector-dimension <dim>', 'Vector embedding dimension', parsePositiveInt)
    .option('--vector-columns <cols>', 'Comma-separated list of vector columns')
    .option('--turbopuffer-api-key <key>', 'Turbopuffer API key (use $ENV_VAR)')
    .option('--turbopuffer-region <region>', 'Turbopuffer region (default gcp-us-central1)')
    .option('--turbopuffer-namespace-prefix <prefix>', 'Prefix prepended to namespace names')
    .option('--turbopuffer-distance-metric <metric>', 'cosine_distance or euclidean_squared')
    .option(
      '--turbopuffer-full-text-columns <cols>',
      'Comma-separated string columns to index for BM25'
    )
    .option(
      '--load-file <path>',
      'Path to a target YAML file: an integration reference with optional overrides and defaults.'
    )
    .option(
      '--load-integration <name>',
      'Destination integration name. Resolves integrations/<name>.yml. Lighter alternative to --load-file when only the integration is needed.'
    );
}

/** Options that make `load run` write only to staging. */
export function addStagedRunOptions(command: Command): Command {
  return command
    .option(
      '--staged-dir <dir>',
      'Write only to staging, in this private folder; `load publish` makes it visible later (local, gcs, s3, postgres)'
    )
    .option(
      '--staged-attempt <id>',
      'Attempt ID recorded in the staging manifest (default: random)'
    )
    .option(
      '--staged-deadline <time>',
      'ISO 8601 time used to estimate whether publish fits before the deadline'
    )
    .option(
      '--staged-disk-reserve <size>',
      'Free disk that staged files, warehouse buffers and a pipeline capture must leave, for example 8GB (8e9 bytes). Default 8GiB. 0 turns the buffer and capture checks off'
    );
}

const STAGED_ATTEMPT = /^[A-Za-z0-9._:-]{1,200}$/;

/** The time `--staged-deadline` names, or undefined without the flag. */
export function parseStagedDeadline(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const deadlineAt = new Date(value);
  if (Number.isNaN(deadlineAt.getTime())) {
    throw new CommandError('--staged-deadline must be an ISO 8601 time.', 2);
  }
  return deadlineAt;
}

/** The staged mode a `load run` asked for, or undefined without `--staged-dir`. */
export function resolveStagedRunOptions(options: {
  stagedDir?: string;
  stagedAttempt?: string;
  stagedDeadline?: string;
  stagedDiskReserve?: string;
}): StagedRunOptions | undefined {
  if (options.stagedDir === undefined) {
    if (
      options.stagedAttempt !== undefined ||
      options.stagedDeadline !== undefined ||
      options.stagedDiskReserve !== undefined
    ) {
      throw new CommandError(
        '--staged-attempt, --staged-deadline and --staged-disk-reserve need --staged-dir.',
        2
      );
    }
    return undefined;
  }
  const attempt = options.stagedAttempt ?? randomUUID();
  if (!STAGED_ATTEMPT.test(attempt)) {
    throw new CommandError('--staged-attempt takes letters, digits, ".", "_", ":" and "-".', 2);
  }
  const deadlineAt = parseStagedDeadline(options.stagedDeadline);
  return {
    dir: options.stagedDir,
    attempt,
    ...(deadlineAt ? { deadlineAt } : {}),
    diskReserveBytes:
      options.stagedDiskReserve === undefined
        ? DEFAULT_STAGED_DISK_RESERVE_BYTES
        : parseMemorySize(options.stagedDiskReserve),
  };
}
