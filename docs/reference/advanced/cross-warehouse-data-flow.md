# Cross-warehouse data flow and residency

This page describes where rows and credentials travel when Dogsled publishes a model
across warehouses, what Dogsled keeps on the host that runs it, and what it leaves
behind. It's for security reviewers and for operators who must meet data residency
rules.

For how cross-warehouse models fit with other models, see
[Build models](../../guides/build-models.md). To set up a published model, see
[Publish a model across warehouses](cross-warehouse-cookbook.md). For the limits, see
[Cross-warehouse publishing limitations](cross-warehouse-limitations.md). For the rest
of Dogsled, see [Security and data handling](../../security-and-data-handling.md).

## Data path

Dogsled runs every step from the host where you run `dogsled model run`. It copies
each source into a temporary stage table in the destination, and it chooses the copy
method for each source separately:

```mermaid
flowchart TD
    subgraph unload_path ["UNLOAD path"]
        SW["Source warehouse"] -->|"Parquet export"| SL[("Staging location")]
        SL -->|"Parquet load"| SA["Stage table in the destination"]
    end
    subgraph stream_path ["Streaming path"]
        SS["Source warehouse or API"] -->|"Driver connection"| HF["Temporary files on the Dogsled host"]
        HF -->|"Loader"| SB["Stage table in the destination"]
    end
    SA --> RT["Result table in the destination"]
    SB --> RT
    RT -->|"Materialization"| TT["Target table"]
```

A publish takes the following steps:

1. For each source, Dogsled copies the source's declared columns into a stage table
   named `_xwh_stage_*` in the destination, by one of these methods:
   - **UNLOAD:** the source warehouse writes Parquet files to the staging location set
     by the destination's `cross_warehouse_staging.uri`, and the destination loads
     them. Dogsled uses this method when the source is Snowflake, BigQuery,
     Databricks, or DuckDB and the destination is Snowflake, BigQuery, Databricks, or
     DuckDB.
   - **Streaming:** Dogsled reads the rows through the source's driver, writes them to
     temporary files on the host, and loads the files into the stage table. Dogsled
     uses this method for PostgreSQL sources, API sources, PostgreSQL destinations,
     destinations without a staging URI, and any source whose UNLOAD fails.
1. The destination runs the model's `SELECT` statement against the stage tables and
   writes the result to a table named `_xwh_result_*`.
1. The destination applies the model's materialization from the result table to the
   target table.

### Rows and the Dogsled host

On the UNLOAD path between Snowflake, BigQuery, and Databricks, rows don't pass
through the Dogsled host. The host sends SQL statements and load jobs, and the
warehouses move the data.

DuckDB runs inside the Dogsled process, so the host is in the row path for every
DuckDB source or destination, even on the UNLOAD path. A DuckDB source writes its
Parquet files from the host, and a DuckDB destination reads them into a database file
on the host. To write to an `s3://`, `gs://`, `gcs://`, or `azure://` location, a
DuckDB source runs `INSTALL httpfs` and `LOAD httpfs`, which can download the DuckDB
extension.

On the streaming path, every row passes through the host.

### Encryption in transit

Dogsled doesn't add its own encryption to these connections. Whether a connection uses
TLS depends on the driver and on the integration's connection settings. For example,
a PostgreSQL source uses TLS only when its `connection.ssl.mode` is set to a value
other than `disable`, or when it uses `iam` auth. Without `connection.ssl`, the driver
reads the `PGSSLMODE` environment variable, and when that's unset too, it connects
without TLS. The `allow`, `prefer`, and `require` modes encrypt the connection without
checking the server certificate; `verify-ca` and `verify-full` check it. Set
`connection.ssl.mode` on every PostgreSQL integration that a published model uses.

The warehouses' own storage integrations and grants control how they reach the staging
location.

## Data on the host disk

For each published model, Dogsled creates a temporary directory named
`$TMPDIR/dogsled-xwh-MODEL-XXXXXX`, where `MODEL` is the model name with every
character other than a letter, digit, underscore, or hyphen replaced by an underscore.
Dogsled sets the directory's mode to `0700`. On a file system that doesn't support
that, the directory keeps the platform default.

On the UNLOAD path, the directory holds no rows. On the streaming path, it holds the
following files:

- JSON Lines chunks of up to 10,000 records each. For a BigQuery destination, Dogsled
  joins a source's chunks into one file.
- With `DOGSLED_XWH_STAGING_FORMAT=parquet`, Parquet copies of those chunks. The JSON
  Lines files stay in the directory too.

Dogsled keeps every streamed source's files until the publish ends, and then removes
the directory, whether the publish succeeds or fails. When the process receives
`SIGINT` or `SIGTERM`, Dogsled removes the directory before the process exits.

Dogsled doesn't encrypt these files, so use disk encryption on the host. If a DuckDB
source or destination uses a local path as its staging URI, the Parquet files are on
the host disk, and Dogsled doesn't remove them.

## Data in host memory

What the host holds in memory depends on the copy method:

- On the UNLOAD path between Snowflake, BigQuery, and Databricks, the host holds SQL
  text, file URIs, row counts, and messages, but no source rows.
- On the streaming path, the Snowflake and Databricks drivers stream rows. The
  PostgreSQL, BigQuery, and DuckDB drivers return a source's whole result at once, so
  the host holds that result in memory while it writes the files. Dogsled also
  receives the whole result of an API source at once.
- While it writes files, Dogsled buffers up to 10,000 records.

The model's `SELECT` statement runs in the destination, not on the host.

## Credentials

Dogsled handles credentials for a publish as follows:

- Integration files refer to credentials with `${{ env.NAME }}` references. With
  `--secrets FILE`, Dogsled also reads values from a YAML file, and those values
  override environment variables that have the same name.
- API sources read their credentials from the process environment. The `--secrets`
  file doesn't apply to them.
- Resolved credentials stay in process memory, in the driver and loader connections,
  for the duration of the publish.
- Dogsled doesn't write credentials to `.dogsled/model-spec/run-state.json` or to the
  temporary files.
- When a model sets `publish`, Dogsled rejects warehouse sources that use `oauth` or
  `oauth_m2m` auth, because a token can expire during a long publish.

## Logs and redaction

Before the publisher reports a warning or an error, it replaces sensitive values in
the message with `[REDACTED]`. It replaces every string of eight or more characters
from the source and destination warehouse integrations, after Dogsled resolves their
secrets. It replaces longer values first, so that a shorter value can't leave part of
a longer one visible. Values shorter than eight characters aren't redacted.

The publisher writes messages only to the CLI's output. Warnings and errors go to
standard error. With `--json` or `--yaml`, the error of each failed model is in the
result on standard output. The publisher doesn't send messages anywhere else.

## Region and residency

Where rows go between regions depends on the copy method:

- On the UNLOAD path between Snowflake, BigQuery, and Databricks, rows move from the
  source warehouse to the staging location, and from there into the destination. The
  host's region doesn't affect where the rows go.
- On the streaming path, and for every DuckDB source or destination, rows pass through
  the host's region, and streamed rows stay in its temporary directory until the
  publish ends.

Dogsled doesn't check that regions are compatible. Put the staging location and the
host in approved regions, and check the egress policies of each warehouse.

## Retention of staged data

Dogsled cleans up staged data as follows:

- **Temporary directory on the host:** Dogsled removes it at the end of every
  publish, and before the process exits on `SIGINT` or `SIGTERM`.
- **Stage and result tables in the destination:** Dogsled drops the `_xwh_stage_*`
  and `_xwh_result_*` tables at the end of every publish, whether it succeeds or
  fails. If a drop fails, Dogsled prints a redacted warning and continues. If it can't
  connect to the destination to clean up, the warning names the tables to drop by
  hand.
- **Interrupted runs:** when `SIGINT` or `SIGTERM` stops the process during a publish,
  Dogsled exits without dropping the stage and result tables, so they can remain in
  the destination with copies of source rows. Drop them by hand.
- **UNLOAD files:** Dogsled doesn't delete the files that UNLOAD writes to the staging
  location. Set a lifecycle rule on the staging prefix.

## What Dogsled doesn't do

Dogsled doesn't do the following:

- Send rows or other data to any service other than the warehouses, staging location,
  and API sources that you configure. For telemetry that third-party drivers send, see
  [Privacy](../../../PRIVACY.md).
- Keep source rows after a publish ends, except the files that UNLOAD writes and the
  tables that an interrupted run leaves.
- Manage cloud IAM, Snowflake storage integrations, Databricks external locations, or
  bucket policies.

## Audit trail

The following records show what a publish did:

- The output of `dogsled model run` on standard error, or its `--json` result.
- The model's entry in `.dogsled/model-spec/run-state.json`, with `lastRunAt`,
  `publishedSnapshotId`, and `publishedAt`. `publishedSnapshotId` is the publish ID,
  which also ends the names of that publish's `_xwh_` tables.
- The destination's query history, under the destination integration's identity. It
  records the final materialization SQL.
- The query and export history of each source warehouse that uses UNLOAD.
- The access logs of the staging prefix, if you turn them on in the object store.
